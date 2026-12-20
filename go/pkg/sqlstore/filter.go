package sqlstore

import (
	"fmt"
	"regexp"
	"strings"
	"unicode"

	"portloom.dev/portloom-go/pkg/core"
	perrors "portloom.dev/portloom-go/pkg/errors"
	"portloom.dev/portloom-go/pkg/spec"
)

var safeSQLIdentifier = regexp.MustCompile(`^[a-zA-Z_][a-zA-Z0-9_]*$`)

// RequireSafeIdentifier enforces a strict alphanumeric + underscore identifier whitelist.
func RequireSafeIdentifier(id, kind string) (string, error) {
	if !safeSQLIdentifier.MatchString(id) {
		return "", perrors.FieldValidationError("query", kind, "contains illegal SQL identifier: "+id)
	}
	return id, nil
}

// ResolveColumnName resolves a dotted field path to its mapped SQL column name.
func ResolveColumnName(rules map[string]spec.RelationalColumnRule, fieldPath string) (string, error) {
	if rule, ok := rules[fieldPath]; ok && strings.TrimSpace(rule.Column) != "" {
		return RequireSafeIdentifier(rule.Column, "column")
	}
	return RequireSafeIdentifier(ToSnakeCase(strings.ReplaceAll(fieldPath, ".", "_")), "column")
}

// ToSnakeCase converts camelCase/PascalCase identifiers to snake_case.
func ToSnakeCase(s string) string {
	var b strings.Builder
	runes := []rune(s)
	for i, r := range runes {
		if unicode.IsUpper(r) {
			if i > 0 && runes[i-1] != '_' {
				b.WriteByte('_')
			}
			b.WriteRune(unicode.ToLower(r))
		} else {
			b.WriteRune(unicode.ToLower(r))
		}
	}
	return b.String()
}

// CompileFilters compiles closed-world FilterComparisons into a parameterized WHERE clause
// including EXISTS subqueries for 1:N child paths such as "lines.productId".
func CompileFilters(
	rel *spec.RelationalBinding,
	rootAlias string,
	filters []core.FilterComparison,
	dialect Dialect,
) (string, []any, error) {
	if len(filters) == 0 {
		return "", nil, nil
	}
	var clauses []string
	var args []any

	nextPH := func(val any) string {
		args = append(args, val)
		return dialect.Placeholder(len(args))
	}

	buildOp := func(colRef string, op core.FilterOp, val any) (string, error) {
		switch op {
		case core.OpIsNull:
			expectNull := val == nil || strings.EqualFold(fmt.Sprint(val), "true")
			if expectNull {
				return colRef + " IS NULL", nil
			}
			return colRef + " IS NOT NULL", nil
		case core.OpIn:
			items, ok := val.([]any)
			if !ok {
				if strs, okS := val.([]string); okS {
					items = make([]any, len(strs))
					for i, s := range strs {
						items[i] = s
					}
				}
			}
			if len(items) == 0 {
				return "1 = 0", nil
			}
			phs := make([]string, len(items))
			for i, it := range items {
				phs[i] = nextPH(it)
			}
			return colRef + " IN (" + strings.Join(phs, ", ") + ")", nil
		case core.OpEq:
			return colRef + " = " + nextPH(val), nil
		case core.OpNeq:
			return colRef + " <> " + nextPH(val), nil
		case core.OpGt:
			return colRef + " > " + nextPH(val), nil
		case core.OpGte:
			return colRef + " >= " + nextPH(val), nil
		case core.OpLt:
			return colRef + " < " + nextPH(val), nil
		case core.OpLte:
			return colRef + " <= " + nextPH(val), nil
		case core.OpContains:
			return colRef + " LIKE " + nextPH("%"+escapeLikeValue(fmt.Sprint(val))+"%") + ` ESCAPE '\'`, nil
		case core.OpContainsIgnoreCase:
			return "LOWER(" + colRef + ") LIKE " + nextPH("%"+escapeLikeValue(strings.ToLower(fmt.Sprint(val)))+"%") + ` ESCAPE '\'`, nil
		case core.OpStartsWith:
			return colRef + " LIKE " + nextPH(escapeLikeValue(fmt.Sprint(val))+"%") + ` ESCAPE '\'`, nil
		default:
			return "", perrors.FieldValidationError("query", "op", "unsupported filter operator: "+string(op))
		}
	}

	for _, f := range filters {
		if dot := strings.IndexByte(f.Field, '.'); dot > 0 {
			prefix := f.Field[:dot]
			if child, ok := rel.Children[prefix]; ok {
				childField := f.Field[dot+1:]
				childCol, err := RequireSafeIdentifier(ToSnakeCase(childField), "filterField")
				if err != nil {
					return "", nil, err
				}
				childTable, err := RequireSafeIdentifier(child.Table, "childTable")
				if err != nil {
					return "", nil, err
				}
				fkCol, err := RequireSafeIdentifier(child.ForeignKey, "foreignKey")
				if err != nil {
					return "", nil, err
				}
				pkCol, err := ResolveColumnName(rel.Columns, rel.PrimaryKey)
				if err != nil {
					return "", nil, err
				}
				inner, err := buildOp("c."+childCol, f.Op, f.Value)
				if err != nil {
					return "", nil, err
				}
				clauses = append(clauses, fmt.Sprintf("EXISTS (SELECT 1 FROM %s c WHERE c.%s = %s.%s AND %s)",
					childTable, fkCol, rootAlias, pkCol, inner))
				continue
			}
		}
		col, err := ResolveColumnName(rel.Columns, f.Field)
		if err != nil {
			return "", nil, err
		}
		pred, err := buildOp(rootAlias+"."+col, f.Op, f.Value)
		if err != nil {
			return "", nil, err
		}
		clauses = append(clauses, pred)
	}
	return " WHERE " + strings.Join(clauses, " AND "), args, nil
}

func escapeLikeValue(s string) string {
	s = strings.ReplaceAll(s, `\`, `\\`)
	s = strings.ReplaceAll(s, `%`, `\%`)
	s = strings.ReplaceAll(s, `_`, `\_`)
	return s
}
