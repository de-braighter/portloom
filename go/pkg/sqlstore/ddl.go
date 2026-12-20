package sqlstore

import (
	"context"
	"database/sql"
	"fmt"
	"strings"

	"portloom.dev/portloom-go/pkg/spec"
	"portloom.dev/portloom-go/pkg/validator"
)

// InfrastructureDDL returns CREATE TABLE IF NOT EXISTS statements for outbox, inbox, and timers.
func InfrastructureDDL(dialect Dialect) []string {
	tsType := "TIMESTAMP"
	boolType := "BOOLEAN"
	if dialect == DialectSQLite {
		tsType = "TEXT"
		boolType = "INTEGER"
	}
	return []string{
		fmt.Sprintf(`CREATE TABLE IF NOT EXISTS portloom_outbox (
			event_id VARCHAR(128) PRIMARY KEY,
			channel VARCHAR(128) NOT NULL,
			event_type VARCHAR(255) NOT NULL,
			ordering_key VARCHAR(255),
			correlation_id VARCHAR(255),
			traceparent VARCHAR(255),
			occurred_at %s NOT NULL,
			payload_type VARCHAR(512),
			payload_json TEXT NOT NULL,
			published %s NOT NULL DEFAULT FALSE,
			attempts INTEGER NOT NULL DEFAULT 0,
			dead_letter %s NOT NULL DEFAULT FALSE,
			dead_letter_reason VARCHAR(1024)
		)`, tsType, boolType, boolType),
		fmt.Sprintf(`CREATE TABLE IF NOT EXISTS portloom_inbox (
			subscription_id VARCHAR(128) NOT NULL,
			idempotency_key VARCHAR(255) NOT NULL,
			processed_at %s NOT NULL,
			PRIMARY KEY (subscription_id, idempotency_key)
		)`, tsType),
		fmt.Sprintf(`CREATE TABLE IF NOT EXISTS portloom_timers (
			timer_id VARCHAR(128) PRIMARY KEY,
			slice_name VARCHAR(128) NOT NULL,
			aggregate_id VARCHAR(255) NOT NULL,
			aggregate_id_type VARCHAR(512),
			timer_name VARCHAR(128) NOT NULL,
			flow_name VARCHAR(128) NOT NULL,
			in_states VARCHAR(1024) NOT NULL,
			due_at %s NOT NULL,
			repeat_every VARCHAR(64),
			max_occurrences INTEGER,
			occurrences_fired INTEGER NOT NULL DEFAULT 0,
			cancelled %s NOT NULL DEFAULT FALSE,
			completed %s NOT NULL DEFAULT FALSE
		)`, tsType, boolType, boolType),
	}
}

// SliceDDL generates CREATE TABLE IF NOT EXISTS statements for a relational slice and its 1:N child tables.
func SliceDDL(doc *spec.Document, sl *spec.Slice, dialect Dialect) ([]string, error) {
	if sl.Relational == nil {
		return nil, nil
	}
	rel := sl.Relational
	fields, order := validator.ResolveProjectionFields(doc, sl.Model)
	pkCol, err := ResolveColumnName(rel.Columns, rel.PrimaryKey)
	if err != nil {
		return nil, err
	}

	var rootCols []string
	for _, fieldName := range order {
		if _, isChild := rel.Children[fieldName]; isChild {
			continue
		}
		fs := fields[fieldName]
		resolved := resolveSchema(doc, fs)
		if resolved != nil && resolved.EffectiveType() == "object" && len(resolved.Properties) > 0 {
			for _, subName := range resolved.PropertyOrder {
				path := fieldName + "." + subName
				colName, err := ResolveColumnName(rel.Columns, path)
				if err != nil {
					return nil, err
				}
				rule := rel.Columns[path]
				rootCols = append(rootCols, colName+" "+sqlColumnType(resolveSchema(doc, resolved.Properties[subName]), rule, dialect))
			}
			continue
		}
		colName, err := ResolveColumnName(rel.Columns, fieldName)
		if err != nil {
			return nil, err
		}
		rule := rel.Columns[fieldName]
		def := colName + " " + sqlColumnType(resolved, rule, dialect)
		if colName == pkCol {
			def += " PRIMARY KEY"
		}
		rootCols = append(rootCols, def)
	}
	if rel.OptimisticLockEnabled {
		lockCol, err := RequireSafeIdentifier(rel.OptimisticLockColumn, "optimisticLock")
		if err != nil {
			return nil, err
		}
		rootCols = append(rootCols, lockCol+" BIGINT NOT NULL DEFAULT 0")
	}

	tableName, err := RequireSafeIdentifier(rel.Table, "table")
	if err != nil {
		return nil, err
	}
	stmts := []string{
		fmt.Sprintf("CREATE TABLE IF NOT EXISTS %s (%s)", tableName, strings.Join(rootCols, ", ")),
	}

	pkType := sqlColumnType(resolveSchema(doc, fields[rel.PrimaryKey]), spec.RelationalColumnRule{}, dialect)
	for _, childField := range rel.ChildOrder {
		child := rel.Children[childField]
		arrSchema := resolveSchema(doc, fields[childField])
		if arrSchema == nil || arrSchema.Items == nil {
			continue
		}
		itemSchema := resolveSchema(doc, arrSchema.Items)
		if itemSchema == nil || len(itemSchema.Properties) == 0 {
			continue
		}
		fkCol, err := RequireSafeIdentifier(child.ForeignKey, "foreignKey")
		if err != nil {
			return nil, err
		}
		childTable, err := RequireSafeIdentifier(child.Table, "childTable")
		if err != nil {
			return nil, err
		}
		childCols := []string{fkCol + " " + pkType + " NOT NULL"}
		for _, propName := range itemSchema.PropertyOrder {
			cName, err := RequireSafeIdentifier(ToSnakeCase(propName), "childColumn")
			if err != nil {
				return nil, err
			}
			childCols = append(childCols, cName+" "+sqlColumnType(resolveSchema(doc, itemSchema.Properties[propName]), spec.RelationalColumnRule{}, dialect))
		}
		stmts = append(stmts, fmt.Sprintf("CREATE TABLE IF NOT EXISTS %s (%s)", childTable, strings.Join(childCols, ", ")))
	}
	return stmts, nil
}

// EnsureSchema executes infrastructure DDL and DDL for every relational slice in the document.
func EnsureSchema(ctx context.Context, db *sql.DB, doc *spec.Document, dialect Dialect) error {
	for _, ddl := range InfrastructureDDL(dialect) {
		if _, err := db.ExecContext(ctx, ddl); err != nil {
			return fmt.Errorf("apply infrastructure ddl: %w", err)
		}
	}
	for _, slName := range doc.Extension.SliceOrder {
		sl := doc.Extension.Slices[slName]
		if sl.Relational == nil {
			continue
		}
		stmts, err := SliceDDL(doc, sl, dialect)
		if err != nil {
			return err
		}
		for _, ddl := range stmts {
			if _, err := db.ExecContext(ctx, ddl); err != nil {
				return fmt.Errorf("apply ddl for slice %s: %w", sl.Name, err)
			}
		}
	}
	return nil
}

func sqlColumnType(s *spec.PortableSchema, rule spec.RelationalColumnRule, dialect Dialect) string {
	if s == nil {
		return "VARCHAR(255)"
	}
	if dialect == DialectSQLite {
		switch s.EffectiveType() {
		case "integer":
			return "INTEGER"
		case "boolean":
			return "INTEGER"
		case "number":
			return "REAL"
		default:
			return "TEXT"
		}
	}
	switch s.EffectiveType() {
	case "integer":
		return "INTEGER"
	case "boolean":
		return "BOOLEAN"
	case "number":
		return "DOUBLE PRECISION"
	case "string":
		switch s.Format {
		case "uuid":
			return "UUID"
		case "decimal":
			prec := 19
			scale := 2
			if rule.Precision != nil {
				prec = *rule.Precision
			}
			if rule.Scale != nil {
				scale = *rule.Scale
			}
			return fmt.Sprintf("DECIMAL(%d, %d)", prec, scale)
		case "date-time":
			return "TIMESTAMP"
		case "duration":
			return "VARCHAR(64)"
		default:
			length := 255
			if rule.Length != nil {
				length = *rule.Length
			} else if s.MaxLength != nil {
				length = *s.MaxLength
			}
			return fmt.Sprintf("VARCHAR(%d)", length)
		}
	default:
		return "VARCHAR(255)"
	}
}

func resolveSchema(doc *spec.Document, s *spec.PortableSchema) *spec.PortableSchema {
	if s == nil {
		return nil
	}
	if s.Ref != "" {
		return doc.ResolveSchemaRef(s.Ref)
	}
	return s
}
