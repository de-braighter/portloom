package main

import (
	"bytes"
	"flag"
	"fmt"
	"go/format"
	"os"
	"path/filepath"
	"sort"
	"strings"
	"unicode"

	"portloom.dev/portloom-go/pkg/spec"
	"portloom.dev/portloom-go/pkg/validator"
)

func main() {
	specPath := flag.String("spec", "", "Path to OpenAPI 3.1 + x-portloom v1.0 YAML contract")
	outDir := flag.String("out", "", "Output directory for generated Go files")
	pkgName := flag.String("pkg", "generated", "Go package name for generated files")
	flag.Parse()

	if *specPath == "" || *outDir == "" {
		fmt.Fprintln(os.Stderr, "usage: portloom-go-codegen -spec <orders.openapi.yaml> -out <dir> [-pkg <package>]")
		os.Exit(2)
	}

	doc, err := spec.ParseFile(*specPath)
	if err != nil {
		fmt.Fprintf(os.Stderr, "parse error: %v\n", err)
		os.Exit(1)
	}
	report := validator.Validate(doc)
	if !report.Valid() {
		fmt.Fprintf(os.Stderr, "validation error:\n%s\n", report.Format())
		os.Exit(1)
	}

	if err := os.MkdirAll(*outDir, 0o755); err != nil {
		fmt.Fprintf(os.Stderr, "mkdir error: %v\n", err)
		os.Exit(1)
	}

	files := map[string]string{
		"types.go":  generateTypes(doc, *pkgName),
		"dtos.go":   generateDTOs(doc, *pkgName),
		"models.go": generateModels(doc, *pkgName),
		"hooks.go":  generateHooks(doc, *pkgName),
		"wiring.go": generateWiring(doc, *pkgName),
	}

	for name, src := range files {
		formatted, err := format.Source([]byte(src))
		if err != nil {
			fmt.Fprintf(os.Stderr, "gofmt error in %s: %v\n%s\n", name, err, src)
			os.Exit(1)
		}
		target := filepath.Join(*outDir, name)
		if err := os.WriteFile(target, formatted, 0o644); err != nil {
			fmt.Fprintf(os.Stderr, "write %s: %v\n", target, err)
			os.Exit(1)
		}
	}
	fmt.Printf("Generated %d Go files into %s (package %s)\n", len(files), *outDir, *pkgName)
}

func generateTypes(doc *spec.Document, pkg string) string {
	var b bytes.Buffer
	writeHeader(&b, pkg)
	for _, name := range doc.Extension.TypeOrder {
		s := doc.Extension.Types[name]
		writeStruct(&b, doc, toPascal(name), s, false)
	}
	return b.String()
}

func generateDTOs(doc *spec.Document, pkg string) string {
	var b bytes.Buffer
	writeHeader(&b, pkg)
	for _, name := range doc.ComponentOrder {
		s := doc.ComponentSchemas[name]
		writeStruct(&b, doc, toPascal(name), s, true)
	}
	return b.String()
}

func generateModels(doc *spec.Document, pkg string) string {
	var b bytes.Buffer
	writeHeader(&b, pkg)
	for _, slName := range doc.Extension.SliceOrder {
		sl := doc.Extension.Slices[slName]
		typeName := toPascal(sl.Name)
		fields, order := validator.ResolveProjectionFields(doc, sl.Model)

		// Emit typed state enum constants if slice declares state.
		var stateEnumName string
		if sl.State != nil {
			stateEnumName = typeName + toPascal(sl.State.Field)
			values := collectSliceStates(doc, sl, fields)
			fmt.Fprintf(&b, "// %s enumerates lifecycle states for slice %q.\n", stateEnumName, sl.Name)
			fmt.Fprintf(&b, "type %s string\n\nconst (\n", stateEnumName)
			for _, v := range values {
				fmt.Fprintf(&b, "\t%s%s %s = %q\n", stateEnumName, toPascal(strings.ToLower(v)), stateEnumName, v)
			}
			b.WriteString(")\n\n")
		}

		// When a slice model directly wraps a single x-portloom type with no overrides, emit a struct matching its fields.
		fmt.Fprintf(&b, "// %s is the generated domain model for slice %q.\n", typeName, sl.Name)
		fmt.Fprintf(&b, "type %s struct {\n", typeName)
		for _, fieldName := range order {
			fs := fields[fieldName]
			goField := toPascal(fieldName)
			goType := resolveModelFieldType(doc, fs, fieldName == stateFieldName(sl), stateEnumName)
			fmt.Fprintf(&b, "\t%s %s `json:%q`\n", goField, goType, fieldName)
		}
		b.WriteString("}\n\n")
	}
	return b.String()
}

type guardInfo struct {
	hookID    string
	ifaceName string
	sliceName string
	modelType string
}

type deciderInfo struct {
	hookID      string
	ifaceName   string
	outcomeType string
	outcomes    []string
	sliceName   string
	modelType   string
	slots       []slotInfo
}

type slotInfo struct {
	slotName  string
	paramName string
	paramType string
}

type converterInfo struct {
	hookID     string
	ifaceName  string
	fieldsName string
	targetType string
	srcFields  []converterField
	sliceName  string
}

type converterField struct {
	name   string
	goName string
	goType string
}

func collectHookInfos(doc *spec.Document) ([]guardInfo, []deciderInfo, []converterInfo) {
	guardSeen := make(map[string]bool)
	deciderSeen := make(map[string]bool)
	convSeen := make(map[string]bool)

	var guards []guardInfo
	var deciders []deciderInfo
	var converters []converterInfo

	for _, slName := range doc.Extension.SliceOrder {
		sl := doc.Extension.Slices[slName]
		modelType := toPascal(sl.Name)

		// Converters from slice.model.map
		mapKeys := make([]string, 0, len(sl.Model.Map))
		for k := range sl.Model.Map {
			mapKeys = append(mapKeys, k)
		}
		sort.Strings(mapKeys)
		for _, target := range mapKeys {
			fm := sl.Model.Map[target]
			if fm.ConverterHook == "" || convSeen[fm.ConverterHook] {
				continue
			}
			convSeen[fm.ConverterHook] = true
			fields, _ := validator.ResolveProjectionFields(doc, sl.Model)
			targetType := goTypeForSchema(doc, fields[target], true, true)
			baseSchema := doc.ResolveSchemaRef(sl.Model.FromSchema)
			var srcFields []converterField
			for _, f := range fm.Fields {
				var fs *spec.PortableSchema
				if baseSchema != nil {
					fs = baseSchema.Properties[f]
				}
				srcFields = append(srcFields, converterField{
					name:   f,
					goName: toPascal(f),
					goType: goTypeForSchema(doc, fs, true, true),
				})
			}
			ifaceName := toPascal(fm.ConverterHook)
			converters = append(converters, converterInfo{
				hookID:     fm.ConverterHook,
				ifaceName:  ifaceName,
				fieldsName: ifaceName + "Fields",
				targetType: targetType,
				srcFields:  srcFields,
				sliceName:  sl.Name,
			})
		}

		for _, fname := range sl.FlowOrder {
			flow := sl.Flows[fname]
			for _, gID := range flow.When.Guards {
				if guardSeen[gID] {
					continue
				}
				guardSeen[gID] = true
				guards = append(guards, guardInfo{
					hookID:    gID,
					ifaceName: toPascal(gID) + "Guard",
					sliceName: sl.Name,
					modelType: modelType,
				})
			}
			if flow.Decide != "" && !deciderSeen[flow.Decide] {
				deciderSeen[flow.Decide] = true
				var slots []slotInfo
				for _, slotName := range flow.LoadOrder {
					step := flow.Load[slotName]
					targetSlice := doc.Extension.Slices[step.Call.Slice]
					paramType := toPascal(step.Call.Slice)
					if targetSlice != nil && isDirectTypeAlias(targetSlice.Model) {
						paramType = toPascal(spec.ExtractSchemaName(targetSlice.Model.FromSchema))
					}
					slots = append(slots, slotInfo{
						slotName:  slotName,
						paramName: toCamel(slotName),
						paramType: paramType,
					})
				}
				base := toPascal(flow.Decide)
				deciders = append(deciders, deciderInfo{
					hookID:      flow.Decide,
					ifaceName:   base + "Decider",
					outcomeType: base + "Outcome",
					outcomes:    append([]string(nil), flow.OnOrder...),
					sliceName:   sl.Name,
					modelType:   modelType,
					slots:       slots,
				})
			}
		}
	}
	return guards, deciders, converters
}

func generateHooks(doc *spec.Document, pkg string) string {
	guards, deciders, converters := collectHookInfos(doc)
	var b bytes.Buffer
	writeHeader(&b, pkg)

	for _, c := range converters {
		fmt.Fprintf(&b, "// %s holds wire source fields for converter hook %q.\n", c.fieldsName, c.hookID)
		fmt.Fprintf(&b, "type %s struct {\n", c.fieldsName)
		for _, f := range c.srcFields {
			fmt.Fprintf(&b, "\t%s %s `json:%q`\n", f.goName, f.goType, f.name)
		}
		b.WriteString("}\n\n")
		fmt.Fprintf(&b, "// %s is the pure, framework-free converter interface for hook %q.\n", c.ifaceName, c.hookID)
		fmt.Fprintf(&b, "type %s interface {\n", c.ifaceName)
		fmt.Fprintf(&b, "\tToRight(fields %s) (%s, error)\n", c.fieldsName, c.targetType)
		fmt.Fprintf(&b, "\tToLeft(value %s) (%s, error)\n", c.targetType, c.fieldsName)
		b.WriteString("}\n\n")
	}

	for _, g := range guards {
		fmt.Fprintf(&b, "// %s is the pure, framework-free guard interface for hook %q.\n", g.ifaceName, g.hookID)
		fmt.Fprintf(&b, "type %s interface {\n", g.ifaceName)
		fmt.Fprintf(&b, "\tCheck(%s %s) error\n", toCamel(g.sliceName), g.modelType)
		b.WriteString("}\n\n")
	}

	for _, d := range deciders {
		fmt.Fprintf(&b, "// %s enumerates exhaustive outcomes for decider hook %q.\n", d.outcomeType, d.hookID)
		fmt.Fprintf(&b, "type %s string\n\nconst (\n", d.outcomeType)
		for _, o := range d.outcomes {
			fmt.Fprintf(&b, "\t%s%s %s = %q\n", d.outcomeType, toPascal(strings.ToLower(o)), d.outcomeType, o)
		}
		b.WriteString(")\n\n")
		fmt.Fprintf(&b, "// %s is the pure, framework-free decision interface for hook %q.\n", d.ifaceName, d.hookID)
		fmt.Fprintf(&b, "type %s interface {\n", d.ifaceName)
		params := []string{fmt.Sprintf("%s %s", toCamel(d.sliceName), d.modelType)}
		for _, sl := range d.slots {
			params = append(params, fmt.Sprintf("%s %s", sl.paramName, sl.paramType))
		}
		fmt.Fprintf(&b, "\tDecide(%s) (%s, error)\n", strings.Join(params, ", "), d.outcomeType)
		b.WriteString("}\n\n")
	}

	b.WriteString("// Hooks bundles every generated pure Go delta hook required by the specification.\n")
	b.WriteString("type Hooks struct {\n")
	for _, c := range converters {
		fmt.Fprintf(&b, "\t%s %s\n", c.ifaceName, c.ifaceName)
	}
	for _, g := range guards {
		fmt.Fprintf(&b, "\t%s %s\n", g.ifaceName, g.ifaceName)
	}
	for _, d := range deciders {
		fmt.Fprintf(&b, "\t%s %s\n", d.ifaceName, d.ifaceName)
	}
	b.WriteString("}\n")
	return b.String()
}

func generateWiring(doc *spec.Document, pkg string) string {
	guards, deciders, converters := collectHookInfos(doc)
	var b bytes.Buffer
	writeHeader(&b, pkg)
	b.WriteString("import (\n\t\"encoding/json\"\n\t\"fmt\"\n\n\t\"portloom.dev/portloom-go/pkg/runtime\"\n)\n\n")

	b.WriteString(`func decodeMap[T any](m map[string]any) (T, error) {
	var zero T
	raw, err := json.Marshal(m)
	if err != nil {
		return zero, err
	}
	if err := json.Unmarshal(raw, &zero); err != nil {
		return zero, err
	}
	return zero, nil
}

func encodeMap(v any) (map[string]any, error) {
	raw, err := json.Marshal(v)
	if err != nil {
		return nil, err
	}
	var out map[string]any
	if err := json.Unmarshal(raw, &out); err != nil {
		return nil, err
	}
	return out, nil
}

`)

	b.WriteString("// RegisterHooks wires typed pure Go hook implementations into a runtime.HookRegistry without reflection.\n")
	b.WriteString("func RegisterHooks(reg *runtime.HookRegistry, h Hooks) error {\n")

	for _, c := range converters {
		fmt.Fprintf(&b, "\tif h.%s == nil {\n\t\treturn fmt.Errorf(\"missing required hook %s\")\n\t}\n", c.ifaceName, c.ifaceName)
		fmt.Fprintf(&b, "\treg.RegisterConverter(%q, runtime.ConverterFunc{\n", c.hookID)
		fmt.Fprintf(&b, "\t\tToRight: func(fields map[string]any) (map[string]any, error) {\n")
		fmt.Fprintf(&b, "\t\t\tin, err := decodeMap[%s](fields)\n\t\t\tif err != nil {\n\t\t\t\treturn nil, err\n\t\t\t}\n", c.fieldsName)
		fmt.Fprintf(&b, "\t\t\tout, err := h.%s.ToRight(in)\n\t\t\tif err != nil {\n\t\t\t\treturn nil, err\n\t\t\t}\n", c.ifaceName)
		b.WriteString("\t\t\treturn encodeMap(out)\n\t\t},\n")
		fmt.Fprintf(&b, "\t\tToLeft: func(value map[string]any) (map[string]any, error) {\n")
		fmt.Fprintf(&b, "\t\t\tin, err := decodeMap[%s](value)\n\t\t\tif err != nil {\n\t\t\t\treturn nil, err\n\t\t\t}\n", c.targetType)
		fmt.Fprintf(&b, "\t\t\tout, err := h.%s.ToLeft(in)\n\t\t\tif err != nil {\n\t\t\t\treturn nil, err\n\t\t\t}\n", c.ifaceName)
		b.WriteString("\t\t\treturn encodeMap(out)\n\t\t},\n\t})\n\n")
	}

	for _, g := range guards {
		fmt.Fprintf(&b, "\tif h.%s == nil {\n\t\treturn fmt.Errorf(\"missing required hook %s\")\n\t}\n", g.ifaceName, g.ifaceName)
		fmt.Fprintf(&b, "\treg.RegisterGuard(%q, func(raw map[string]any) error {\n", g.hookID)
		fmt.Fprintf(&b, "\t\tentity, err := decodeMap[%s](raw)\n\t\tif err != nil {\n\t\t\treturn err\n\t\t}\n", g.modelType)
		fmt.Fprintf(&b, "\t\treturn h.%s.Check(entity)\n\t})\n\n", g.ifaceName)
	}

	for _, d := range deciders {
		fmt.Fprintf(&b, "\tif h.%s == nil {\n\t\treturn fmt.Errorf(\"missing required hook %s\")\n\t}\n", d.ifaceName, d.ifaceName)
		var outLits []string
		for _, o := range d.outcomes {
			outLits = append(outLits, fmt.Sprintf("%q", o))
		}
		fmt.Fprintf(&b, "\treg.RegisterDecider(%q, []string{%s}, func(raw map[string]any, slots map[string]map[string]any) (string, error) {\n", d.hookID, strings.Join(outLits, ", "))
		fmt.Fprintf(&b, "\t\tentity, err := decodeMap[%s](raw)\n\t\tif err != nil {\n\t\t\treturn \"\", err\n\t\t}\n", d.modelType)
		callArgs := []string{"entity"}
		for _, sl := range d.slots {
			fmt.Fprintf(&b, "\t\t%s, err := decodeMap[%s](slots[%q])\n\t\tif err != nil {\n\t\t\treturn \"\", err\n\t\t}\n", sl.paramName, sl.paramType, sl.slotName)
			callArgs = append(callArgs, sl.paramName)
		}
		fmt.Fprintf(&b, "\t\toutcome, err := h.%s.Decide(%s)\n\t\tif err != nil {\n\t\t\treturn \"\", err\n\t\t}\n\t\treturn string(outcome), nil\n\t})\n\n", d.ifaceName, strings.Join(callArgs, ", "))
	}

	b.WriteString("\treturn nil\n}\n")
	return b.String()
}

func writeHeader(b *bytes.Buffer, pkg string) {
	b.WriteString("// Code generated by portloom-go-codegen; DO NOT EDIT.\n")
	fmt.Fprintf(b, "package %s\n\n", pkg)
}

func writeStruct(b *bytes.Buffer, doc *spec.Document, typeName string, s *spec.PortableSchema, includeOptionalOmit bool) {
	if s == nil {
		return
	}
	fmt.Fprintf(b, "// %s is generated from the OpenAPI 3.1 contract.\n", typeName)
	fmt.Fprintf(b, "type %s struct {\n", typeName)
	for _, propName := range s.PropertyOrder {
		ps := s.Properties[propName]
		req := s.HasRequired(propName)
		goField := toPascal(propName)
		goType := goTypeForSchema(doc, ps, req, !includeOptionalOmit)
		tag := propName
		if includeOptionalOmit && !req && !strings.HasPrefix(goType, "[]") {
			tag += ",omitempty"
		}
		fmt.Fprintf(b, "\t%s %s `json:%q`\n", goField, goType, tag)
	}
	b.WriteString("}\n\n")
}

func resolveModelFieldType(doc *spec.Document, s *spec.PortableSchema, isStateField bool, stateEnumName string) string {
	if isStateField && stateEnumName != "" {
		return stateEnumName
	}
	return goTypeForSchema(doc, s, true, true)
}

func goTypeForSchema(_ *spec.Document, s *spec.PortableSchema, required bool, valueType bool) string {
	if s == nil {
		return "any"
	}
	if s.Ref != "" {
		name := toPascal(spec.ExtractSchemaName(s.Ref))
		if !required && !valueType {
			return "*" + name
		}
		return name
	}
	var base string
	switch s.EffectiveType() {
	case "string":
		base = "string"
	case "integer":
		base = "int64"
	case "number":
		base = "float64"
	case "boolean":
		base = "bool"
	case "array":
		elem := goTypeForSchema(nil, s.Items, true, true)
		return "[]" + elem
	case "object":
		base = "map[string]any"
	default:
		base = "any"
	}
	if !required && !valueType && base != "map[string]any" && base != "any" {
		return "*" + base
	}
	return base
}

func collectSliceStates(_ *spec.Document, sl *spec.Slice, fields map[string]*spec.PortableSchema) []string {
	seen := make(map[string]bool)
	var out []string
	add := func(st string) {
		if st != "" && !seen[st] {
			seen[st] = true
			out = append(out, st)
		}
	}
	if fs := fields[sl.State.Field]; fs != nil && len(fs.Enum) > 0 {
		for _, v := range fs.Enum {
			add(v)
		}
	}
	add(sl.State.Initial)
	for _, flow := range sl.Flows {
		for _, s := range flow.When.StateIn {
			add(s)
		}
		if flow.Outcome != nil {
			add(flow.Outcome.ToState)
		}
		for _, b := range flow.On {
			add(b.ToState)
		}
	}
	for _, t := range sl.State.Terminal {
		add(t)
	}
	return out
}

func isDirectTypeAlias(proj spec.Projection) bool {
	return strings.HasPrefix(proj.FromSchema, "#/x-portloom/types/") &&
		len(proj.Include) == 0 &&
		len(proj.Exclude) == 0 &&
		len(proj.AddFields) == 0 &&
		len(proj.Map) == 0
}

func stateFieldName(sl *spec.Slice) string {
	if sl.State == nil {
		return ""
	}
	return sl.State.Field
}

func toPascal(raw string) string {
	var parts []string
	var curr strings.Builder
	for _, r := range raw {
		if r == '-' || r == '_' || r == '.' || r == ':' {
			if curr.Len() > 0 {
				parts = append(parts, curr.String())
				curr.Reset()
			}
			continue
		}
		curr.WriteRune(r)
	}
	if curr.Len() > 0 {
		parts = append(parts, curr.String())
	}
	var out strings.Builder
	for _, p := range parts {
		runes := []rune(p)
		if len(runes) == 0 {
			continue
		}
		out.WriteRune(unicode.ToUpper(runes[0]))
		out.WriteString(string(runes[1:]))
	}
	return out.String()
}

func toCamel(raw string) string {
	p := toPascal(raw)
	if p == "" {
		return ""
	}
	runes := []rune(p)
	runes[0] = unicode.ToLower(runes[0])
	return string(runes)
}
