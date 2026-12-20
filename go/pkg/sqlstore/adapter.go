package sqlstore

import (
	"context"
	"database/sql"
	"errors"
	"fmt"
	"strings"

	"portloom.dev/portloom-go/pkg/core"
	perrors "portloom.dev/portloom-go/pkg/errors"
	"portloom.dev/portloom-go/pkg/spec"
	"portloom.dev/portloom-go/pkg/validator"
)

type fieldColMapping struct {
	fieldName  string
	subName    string
	colName    string
	schema     *spec.PortableSchema
	scale      int
	isVO       bool
	voSubSpecs []fieldColMapping
}

type childColMapping struct {
	fieldName string
	schema    *spec.PortableSchema
	colName   string
}

type childMeta struct {
	spec    spec.RelationalChildTable
	columns []childColMapping
}

// PersistenceAdapter implements runtime.PersistencePort over database/sql (CGo-free).
type PersistenceAdapter struct {
	db                  *sql.DB
	dialect             Dialect
	sliceName           string
	rel                 *spec.RelationalBinding
	pkColumn            string
	rootFields          []fieldColMapping
	children            []childMeta
	sortColumnWhitelist map[string]string
}

// NewPersistenceAdapter builds a relational PersistenceAdapter directly from the spec AST.
func NewPersistenceAdapter(db *sql.DB, dialect Dialect, doc *spec.Document, sl *spec.Slice) (*PersistenceAdapter, error) {
	rel := sl.Relational
	if rel == nil {
		return nil, fmt.Errorf("slice '%s' has no relational binding", sl.Name)
	}
	pkCol, err := ResolveColumnName(rel.Columns, rel.PrimaryKey)
	if err != nil {
		return nil, err
	}
	fields, order := validator.ResolveProjectionFields(doc, sl.Model)
	whitelist := make(map[string]string)
	var rootMappings []fieldColMapping
	var childMetas []childMeta

	for _, name := range order {
		fs := resolveSchema(doc, fields[name])
		if childSpec, isChild := rel.Children[name]; isChild {
			var cols []childColMapping
			if fs != nil && fs.Items != nil {
				itemSchema := resolveSchema(doc, fs.Items)
				if itemSchema != nil {
					for _, propName := range itemSchema.PropertyOrder {
						cName, err := RequireSafeIdentifier(ToSnakeCase(propName), "childColumn")
						if err != nil {
							return nil, err
						}
						cols = append(cols, childColMapping{
							fieldName: propName,
							schema:    resolveSchema(doc, itemSchema.Properties[propName]),
							colName:   cName,
						})
					}
				}
			}
			childMetas = append(childMetas, childMeta{spec: childSpec, columns: cols})
			continue
		}

		if fs != nil && fs.EffectiveType() == "object" && len(fs.Properties) > 0 {
			var subs []fieldColMapping
			for _, subName := range fs.PropertyOrder {
				path := name + "." + subName
				colName, err := ResolveColumnName(rel.Columns, path)
				if err != nil {
					return nil, err
				}
				subSchema := resolveSchema(doc, fs.Properties[subName])
				rule := rel.Columns[path]
				scale := 2
				if rule.Scale != nil {
					scale = *rule.Scale
				}
				subs = append(subs, fieldColMapping{
					fieldName: name,
					subName:   subName,
					colName:   colName,
					schema:    subSchema,
					scale:     scale,
				})
				whitelist[path] = colName
				whitelist[colName] = colName
				whitelist[subName] = colName
			}
			rootMappings = append(rootMappings, fieldColMapping{
				fieldName:  name,
				schema:     fs,
				isVO:       true,
				voSubSpecs: subs,
			})
			continue
		}

		colName, err := ResolveColumnName(rel.Columns, name)
		if err != nil {
			return nil, err
		}
		rule := rel.Columns[name]
		scale := 2
		if rule.Scale != nil {
			scale = *rule.Scale
		}
		rootMappings = append(rootMappings, fieldColMapping{
			fieldName: name,
			colName:   colName,
			schema:    fs,
			scale:     scale,
		})
		whitelist[name] = colName
		whitelist[colName] = colName
	}

	if rel.OptimisticLockEnabled {
		lockCol, err := RequireSafeIdentifier(rel.OptimisticLockColumn, "optimisticLock")
		if err != nil {
			return nil, err
		}
		whitelist[lockCol] = lockCol
	}

	return &PersistenceAdapter{
		db:                  db,
		dialect:             dialect,
		sliceName:           sl.Name,
		rel:                 rel,
		pkColumn:            pkCol,
		rootFields:          rootMappings,
		children:            childMetas,
		sortColumnWhitelist: whitelist,
	}, nil
}

func (a *PersistenceAdapter) Insert(ctx context.Context, entity map[string]any) (core.Versioned, error) {
	colNames, args := a.flattenRoot(entity)
	if a.rel.OptimisticLockEnabled {
		colNames = append(colNames, a.rel.OptimisticLockColumn)
		args = append(args, int64(0))
	}
	phs := make([]string, len(colNames))
	for i := range colNames {
		phs[i] = a.dialect.Placeholder(i + 1)
	}
	query := fmt.Sprintf("INSERT INTO %s (%s) VALUES (%s)",
		a.rel.Table, strings.Join(colNames, ", "), strings.Join(phs, ", "))
	q := activeQuerier(ctx, a.db)
	if _, err := q.ExecContext(ctx, query, args...); err != nil {
		return core.Versioned{}, err
	}
	id := fmt.Sprint(entity[a.rel.PrimaryKey])
	if err := a.insertChildren(ctx, q, id, entity); err != nil {
		return core.Versioned{}, err
	}
	return core.Versioned{Value: entity, Version: 0}, nil
}

func (a *PersistenceAdapter) ReadVersioned(ctx context.Context, id string) (core.Versioned, bool, error) {
	selectCols := a.rootSelectColumns()
	query := fmt.Sprintf("SELECT %s FROM %s WHERE %s = %s",
		strings.Join(selectCols, ", "), a.rel.Table, a.pkColumn, a.dialect.Placeholder(1))
	q := activeQuerier(ctx, a.db)
	row := q.QueryRowContext(ctx, query, id)
	ver, found, err := a.scanRootRow(ctx, q, row)
	if err != nil || !found {
		return core.Versioned{}, found, err
	}
	return ver, true, nil
}

func (a *PersistenceAdapter) UpdateVersioned(ctx context.Context, entity map[string]any, expectedVersion int64) (core.Versioned, error) {
	id := fmt.Sprint(entity[a.rel.PrimaryKey])
	colNames, colArgs := a.flattenRoot(entity)
	var assignments []string
	var args []any
	for i, c := range colNames {
		if c == a.pkColumn {
			continue
		}
		args = append(args, colArgs[i])
		assignments = append(assignments, fmt.Sprintf("%s = %s", c, a.dialect.Placeholder(len(args))))
	}
	var query string
	if a.rel.OptimisticLockEnabled {
		assignments = append(assignments, fmt.Sprintf("%s = %s + 1", a.rel.OptimisticLockColumn, a.rel.OptimisticLockColumn))
		args = append(args, id)
		pkPH := a.dialect.Placeholder(len(args))
		args = append(args, expectedVersion)
		verPH := a.dialect.Placeholder(len(args))
		query = fmt.Sprintf("UPDATE %s SET %s WHERE %s = %s AND %s = %s",
			a.rel.Table, strings.Join(assignments, ", "), a.pkColumn, pkPH, a.rel.OptimisticLockColumn, verPH)
	} else {
		args = append(args, id)
		query = fmt.Sprintf("UPDATE %s SET %s WHERE %s = %s",
			a.rel.Table, strings.Join(assignments, ", "), a.pkColumn, a.dialect.Placeholder(len(args)))
	}

	q := activeQuerier(ctx, a.db)
	res, err := q.ExecContext(ctx, query, args...)
	if err != nil {
		return core.Versioned{}, err
	}
	affected, err := res.RowsAffected()
	if err != nil {
		return core.Versioned{}, err
	}
	if affected == 0 {
		actual := int64(-1)
		if existing, found, _ := a.ReadVersioned(ctx, id); found {
			actual = existing.Version
		}
		return core.Versioned{}, perrors.OptimisticLockError(a.sliceName, id, expectedVersion, actual)
	}
	if err := a.deleteChildren(ctx, q, id); err != nil {
		return core.Versioned{}, err
	}
	if err := a.insertChildren(ctx, q, id, entity); err != nil {
		return core.Versioned{}, err
	}
	return core.Versioned{Value: entity, Version: expectedVersion + 1}, nil
}

func (a *PersistenceAdapter) Upsert(ctx context.Context, entity map[string]any) (core.Versioned, error) {
	id := fmt.Sprint(entity[a.rel.PrimaryKey])
	existing, found, err := a.ReadVersioned(ctx, id)
	if err != nil {
		return core.Versioned{}, err
	}
	if found {
		return a.UpdateVersioned(ctx, entity, existing.Version)
	}
	return a.Insert(ctx, entity)
}

func (a *PersistenceAdapter) Delete(ctx context.Context, id string) error {
	q := activeQuerier(ctx, a.db)
	if err := a.deleteChildren(ctx, q, id); err != nil {
		return err
	}
	query := fmt.Sprintf("DELETE FROM %s WHERE %s = %s", a.rel.Table, a.pkColumn, a.dialect.Placeholder(1))
	_, err := q.ExecContext(ctx, query, id)
	return err
}

func (a *PersistenceAdapter) Search(ctx context.Context, req core.SearchRequest) (core.SearchResponse, error) {
	whereClause, args, err := CompileFilters(a.rel, "r", req.Filters, a.dialect)
	if err != nil {
		return core.SearchResponse{}, err
	}
	q := activeQuerier(ctx, a.db)
	countSQL := fmt.Sprintf("SELECT COUNT(*) FROM %s r%s", a.rel.Table, whereClause)
	var total int64
	if err := q.QueryRowContext(ctx, countSQL, args...).Scan(&total); err != nil {
		return core.SearchResponse{}, err
	}

	cols := a.rootSelectColumns()
	aliasedCols := make([]string, len(cols))
	for i, c := range cols {
		aliasedCols[i] = "r." + c
	}
	var sb strings.Builder
	fmt.Fprintf(&sb, "SELECT %s FROM %s r%s", strings.Join(aliasedCols, ", "), a.rel.Table, whereClause)

	if len(req.Sort) > 0 {
		var orderParts []string
		for _, sc := range req.Sort {
			safeCol, ok := a.sortColumnWhitelist[sc.Field]
			if !ok {
				return core.SearchResponse{}, perrors.FieldValidationError(
					a.sliceName, "sortField", "is not an allowed sort field: "+sc.Field)
			}
			dir := strings.ToUpper(sc.Direction)
			if dir != "DESC" {
				dir = "ASC"
			}
			orderParts = append(orderParts, "r."+safeCol+" "+dir)
		}
		sb.WriteString(" ORDER BY ")
		sb.WriteString(strings.Join(orderParts, ", "))
	}

	queryArgs := append([]any(nil), args...)
	queryArgs = append(queryArgs, req.Size)
	limitPH := a.dialect.Placeholder(len(queryArgs))
	offset := req.Page * req.Size
	queryArgs = append(queryArgs, offset)
	offsetPH := a.dialect.Placeholder(len(queryArgs))
	fmt.Fprintf(&sb, " LIMIT %s OFFSET %s", limitPH, offsetPH)

	rows, err := q.QueryContext(ctx, sb.String(), queryArgs...)
	if err != nil {
		return core.SearchResponse{}, err
	}
	defer rows.Close()

	var rawEntities []core.Versioned
	for rows.Next() {
		ver, err := a.scanRootFromScanner(rows)
		if err != nil {
			return core.SearchResponse{}, err
		}
		rawEntities = append(rawEntities, ver)
	}
	if err := rows.Err(); err != nil {
		return core.SearchResponse{}, err
	}
	_ = rows.Close()

	// Load 1:N children after closing root rows cursor (avoids busy connection on single-conn SQLite).
	for i := range rawEntities {
		id := fmt.Sprint(rawEntities[i].Value[a.rel.PrimaryKey])
		if err := a.populateChildren(ctx, q, id, rawEntities[i].Value); err != nil {
			return core.SearchResponse{}, err
		}
	}

	return core.SearchResponse{
		Items:         rawEntities,
		Page:          req.Page,
		Size:          req.Size,
		TotalElements: total,
	}, nil
}

func (a *PersistenceAdapter) rootSelectColumns() []string {
	var cols []string
	for _, f := range a.rootFields {
		if f.isVO {
			for _, sub := range f.voSubSpecs {
				cols = append(cols, sub.colName)
			}
		} else {
			cols = append(cols, f.colName)
		}
	}
	if a.rel.OptimisticLockEnabled {
		cols = append(cols, a.rel.OptimisticLockColumn)
	}
	return cols
}

func (a *PersistenceAdapter) flattenRoot(entity map[string]any) ([]string, []any) {
	var cols []string
	var args []any
	for _, f := range a.rootFields {
		if f.isVO {
			voMap, _ := entity[f.fieldName].(map[string]any)
			for _, sub := range f.voSubSpecs {
				cols = append(cols, sub.colName)
				var raw any
				if voMap != nil {
					raw = voMap[sub.subName]
				}
				args = append(args, a.toSQLValue(raw, sub.schema))
			}
		} else {
			cols = append(cols, f.colName)
			args = append(args, a.toSQLValue(entity[f.fieldName], f.schema))
		}
	}
	return cols, args
}

func (a *PersistenceAdapter) toSQLValue(val any, schema *spec.PortableSchema) any {
	if val == nil {
		return nil
	}
	if schema != nil && schema.EffectiveType() == "boolean" {
		if b, ok := val.(bool); ok {
			return a.dialect.BoolParam(b)
		}
	}
	return val
}

func (a *PersistenceAdapter) insertChildren(ctx context.Context, q querier, parentID string, entity map[string]any) error {
	for _, cm := range a.children {
		rawSlice := entity[cm.spec.FieldName]
		if rawSlice == nil {
			continue
		}
		items, ok := rawSlice.([]any)
		if !ok {
			continue
		}
		for _, rawItem := range items {
			itemMap, ok := rawItem.(map[string]any)
			if !ok {
				continue
			}
			cols := []string{cm.spec.ForeignKey}
			args := []any{parentID}
			for _, col := range cm.columns {
				cols = append(cols, col.colName)
				args = append(args, a.toSQLValue(itemMap[col.fieldName], col.schema))
			}
			phs := make([]string, len(cols))
			for i := range cols {
				phs[i] = a.dialect.Placeholder(i + 1)
			}
			query := fmt.Sprintf("INSERT INTO %s (%s) VALUES (%s)",
				cm.spec.Table, strings.Join(cols, ", "), strings.Join(phs, ", "))
			if _, err := q.ExecContext(ctx, query, args...); err != nil {
				return err
			}
		}
	}
	return nil
}

func (a *PersistenceAdapter) deleteChildren(ctx context.Context, q querier, parentID string) error {
	for _, cm := range a.children {
		query := fmt.Sprintf("DELETE FROM %s WHERE %s = %s",
			cm.spec.Table, cm.spec.ForeignKey, a.dialect.Placeholder(1))
		if _, err := q.ExecContext(ctx, query, parentID); err != nil {
			return err
		}
	}
	return nil
}

type rowScanner interface {
	Scan(dest ...any) error
}

func (a *PersistenceAdapter) scanRootRow(ctx context.Context, q querier, row *sql.Row) (core.Versioned, bool, error) {
	ver, err := a.scanRootFromScanner(row)
	if err != nil {
		if errors.Is(err, sql.ErrNoRows) {
			return core.Versioned{}, false, nil
		}
		return core.Versioned{}, false, err
	}
	id := fmt.Sprint(ver.Value[a.rel.PrimaryKey])
	if err := a.populateChildren(ctx, q, id, ver.Value); err != nil {
		return core.Versioned{}, false, err
	}
	return ver, true, nil
}

func (a *PersistenceAdapter) scanRootFromScanner(sc rowScanner) (core.Versioned, error) {
	cols := a.rootSelectColumns()
	raw := make([]any, len(cols))
	ptrs := make([]any, len(cols))
	for i := range raw {
		ptrs[i] = &raw[i]
	}
	if err := sc.Scan(ptrs...); err != nil {
		return core.Versioned{}, err
	}
	entity := make(map[string]any, len(a.rootFields))
	idx := 0
	for _, f := range a.rootFields {
		if f.isVO {
			vo := make(map[string]any, len(f.voSubSpecs))
			for _, sub := range f.voSubSpecs {
				vo[sub.subName] = decodeSQLValue(raw[idx], sub.schema, sub.scale)
				idx++
			}
			entity[f.fieldName] = vo
		} else {
			entity[f.fieldName] = decodeSQLValue(raw[idx], f.schema, f.scale)
			idx++
		}
	}
	var version int64
	if a.rel.OptimisticLockEnabled {
		version = asInt64(raw[idx])
	}
	return core.Versioned{Value: entity, Version: version}, nil
}

func (a *PersistenceAdapter) populateChildren(ctx context.Context, q querier, parentID string, entity map[string]any) error {
	for _, cm := range a.children {
		colNames := make([]string, len(cm.columns))
		for i, c := range cm.columns {
			colNames[i] = c.colName
		}
		query := fmt.Sprintf("SELECT %s FROM %s WHERE %s = %s",
			strings.Join(colNames, ", "), cm.spec.Table, cm.spec.ForeignKey, a.dialect.Placeholder(1))
		if cm.spec.OrderBy != "" {
			ordCol, err := RequireSafeIdentifier(ToSnakeCase(cm.spec.OrderBy), "orderBy")
			if err != nil {
				return err
			}
			query += " ORDER BY " + ordCol + " ASC"
		}
		rows, err := q.QueryContext(ctx, query, parentID)
		if err != nil {
			return err
		}
		items := make([]any, 0)
		for rows.Next() {
			raw := make([]any, len(cm.columns))
			ptrs := make([]any, len(cm.columns))
			for i := range raw {
				ptrs[i] = &raw[i]
			}
			if err := rows.Scan(ptrs...); err != nil {
				_ = rows.Close()
				return err
			}
			item := make(map[string]any, len(cm.columns))
			for i, c := range cm.columns {
				item[c.fieldName] = decodeSQLValue(raw[i], c.schema, 2)
			}
			items = append(items, item)
		}
		if err := rows.Err(); err != nil {
			_ = rows.Close()
			return err
		}
		_ = rows.Close()
		entity[cm.spec.FieldName] = items
	}
	return nil
}

func decodeSQLValue(raw any, schema *spec.PortableSchema, scale int) any {
	if raw == nil {
		return nil
	}
	if b, ok := raw.([]byte); ok {
		raw = string(b)
	}
	if schema == nil {
		return raw
	}
	switch schema.EffectiveType() {
	case "integer":
		return asInt64(raw)
	case "boolean":
		return ParseBool(raw)
	case "string":
		if schema.Format == "decimal" {
			if formatted, err := core.FormatDecimal(raw, scale); err == nil {
				return formatted
			}
		}
		return fmt.Sprint(raw)
	default:
		return raw
	}
}

func asInt64(raw any) int64 {
	switch v := raw.(type) {
	case int64:
		return v
	case int32:
		return int64(v)
	case int:
		return int64(v)
	case float64:
		return int64(v)
	case string:
		var n int64
		_, _ = fmt.Sscanf(strings.TrimSpace(v), "%d", &n)
		return n
	default:
		var n int64
		_, _ = fmt.Sscanf(fmt.Sprint(v), "%d", &n)
		return n
	}
}
