package spec

import (
	"fmt"
	"os"
	"path/filepath"
	"sort"
	"strconv"
	"strings"
	"time"

	"gopkg.in/yaml.v3"
)

// ParseFile parses an OpenAPI 3.1 + x-portloom v1.0 YAML file and loads any referenced upstream specs.
func ParseFile(path string) (*Document, error) {
	data, err := os.ReadFile(path)
	if err != nil {
		return nil, fmt.Errorf("read spec %s: %w", path, err)
	}
	return ParseBytes(data, filepath.Dir(path))
}

// ParseBytes parses OpenAPI 3.1 + x-portloom v1.0 YAML bytes with baseDir for relative upstream specs.
func ParseBytes(data []byte, baseDir string) (*Document, error) {
	var rootNode yaml.Node
	if err := yaml.Unmarshal(data, &rootNode); err != nil {
		return nil, fmt.Errorf("parse yaml: %w", err)
	}
	if rootNode.Kind != yaml.DocumentNode || len(rootNode.Content) == 0 {
		return nil, fmt.Errorf("empty yaml document")
	}
	docMap, err := nodeToAny(rootNode.Content[0])
	if err != nil {
		return nil, err
	}
	raw, ok := docMap.(map[string]any)
	if !ok {
		return nil, fmt.Errorf("root OpenAPI document must be a mapping")
	}

	doc := &Document{
		OpenAPI:           asString(raw["openapi"]),
		ComponentSchemas:  make(map[string]*PortableSchema),
		UpstreamDocuments: make(map[string]*UpstreamDocument),
		Raw:               raw,
	}
	if info := asMap(raw["info"]); info != nil {
		doc.Title = asString(info["title"])
		doc.Version = asString(info["version"])
	}

	// Parse component schemas preserving YAML key order.
	if compNode := findMappingValue(rootNode.Content[0], "components"); compNode != nil {
		if schemasNode := findMappingValue(compNode, "schemas"); schemasNode != nil && schemasNode.Kind == yaml.MappingNode {
			for i := 0; i < len(schemasNode.Content); i += 2 {
				name := schemasNode.Content[i].Value
				s, err := parseSchemaNode(schemasNode.Content[i+1])
				if err != nil {
					return nil, fmt.Errorf("parse component schema %s: %w", name, err)
				}
				doc.ComponentSchemas[name] = s
				doc.ComponentOrder = append(doc.ComponentOrder, name)
			}
		}
	}

	// Parse x-portloom extension.
	extNode := findMappingValue(rootNode.Content[0], "x-portloom")
	if extNode == nil {
		return nil, fmt.Errorf("missing required 'x-portloom' root extension")
	}
	ext, err := parseExtensionNode(extNode)
	if err != nil {
		return nil, err
	}
	doc.Extension = ext

	// Load referenced upstream OpenAPI files.
	for name, up := range doc.Extension.Upstreams {
		if up.Spec == "" {
			continue
		}
		upPath := up.Spec
		if !filepath.IsAbs(upPath) && baseDir != "" {
			upPath = filepath.Join(baseDir, up.Spec)
		}
		upDoc, err := parseUpstreamFile(upPath)
		if err != nil {
			return nil, fmt.Errorf("load upstream %s spec (%s): %w", name, upPath, err)
		}
		doc.UpstreamDocuments[name] = upDoc
	}

	// Parse OpenAPI paths declaring x-portloom.
	globalSecNode := findMappingValue(rootNode.Content[0], "security")
	if pathsNode := findMappingValue(rootNode.Content[0], "paths"); pathsNode != nil && pathsNode.Kind == yaml.MappingNode {
		for i := 0; i < len(pathsNode.Content); i += 2 {
			pathPattern := pathsNode.Content[i].Value
			pathItemNode := pathsNode.Content[i+1]
			if pathItemNode.Kind != yaml.MappingNode {
				continue
			}
			sharedParams := parsePathParams(findMappingValue(pathItemNode, "parameters"))
			for j := 0; j < len(pathItemNode.Content); j += 2 {
				methodKey := strings.ToLower(pathItemNode.Content[j].Value)
				switch methodKey {
				case "get", "post", "put", "patch", "delete":
				default:
					continue
				}
				opNode := pathItemNode.Content[j+1]
				opExtNode := findMappingValue(opNode, "x-portloom")
				if opExtNode == nil {
					continue
				}
				op, err := parsePathOperation(pathPattern, strings.ToUpper(methodKey), opNode, opExtNode, sharedParams, globalSecNode, doc)
				if err != nil {
					return nil, fmt.Errorf("parse path %s %s: %w", strings.ToUpper(methodKey), pathPattern, err)
				}
				doc.PathOperations = append(doc.PathOperations, op)
			}
		}
	}

	return doc, nil
}

func parseExtensionNode(node *yaml.Node) (Extension, error) {
	ext := Extension{
		Context:   make(map[string]ContextSlot),
		Types:     make(map[string]*PortableSchema),
		Templates: make(map[string]FlowDefinition),
		Upstreams: make(map[string]Upstream),
		Channels:  make(map[string]Channel),
		Slices:    make(map[string]*Slice),
	}
	ext.Version = findString(node, "version")

	if ctxNode := findMappingValue(node, "context"); ctxNode != nil && ctxNode.Kind == yaml.MappingNode {
		for i := 0; i < len(ctxNode.Content); i += 2 {
			name := ctxNode.Content[i].Value
			v := ctxNode.Content[i+1]
			schema, err := parseSchemaNode(findMappingValue(v, "schema"))
			if err != nil {
				return ext, err
			}
			req := true
			if r, ok := findBool(v, "required"); ok {
				req = r
			}
			ext.Context[name] = ContextSlot{
				Name:         name,
				Schema:       schema,
				Source:       findString(v, "source"),
				ProviderHook: findString(v, "providerHook"),
				Required:     req,
			}
		}
	}

	if typesNode := findMappingValue(node, "types"); typesNode != nil && typesNode.Kind == yaml.MappingNode {
		for i := 0; i < len(typesNode.Content); i += 2 {
			name := typesNode.Content[i].Value
			s, err := parseSchemaNode(typesNode.Content[i+1])
			if err != nil {
				return ext, fmt.Errorf("parse type %s: %w", name, err)
			}
			ext.Types[name] = s
			ext.TypeOrder = append(ext.TypeOrder, name)
		}
	}

	if tplNode := findMappingValue(node, "templates"); tplNode != nil && tplNode.Kind == yaml.MappingNode {
		for i := 0; i < len(tplNode.Content); i += 2 {
			name := tplNode.Content[i].Value
			flow, err := parseFlowNode(name, tplNode.Content[i+1])
			if err != nil {
				return ext, err
			}
			ext.Templates[name] = *flow
		}
	}

	if upNode := findMappingValue(node, "upstreams"); upNode != nil && upNode.Kind == yaml.MappingNode {
		for i := 0; i < len(upNode.Content); i += 2 {
			name := upNode.Content[i].Value
			v := upNode.Content[i+1]
			res, err := parseResilience(findMappingValue(v, "resilience"))
			if err != nil {
				return ext, fmt.Errorf("upstream %s resilience: %w", name, err)
			}
			ext.Upstreams[name] = Upstream{
				Name:        name,
				Spec:        findString(v, "spec"),
				AuthProfile: findString(v, "authProfile"),
				Resilience:  res,
			}
		}
	}

	if chNode := findMappingValue(node, "channels"); chNode != nil && chNode.Kind == yaml.MappingNode {
		for i := 0; i < len(chNode.Content); i += 2 {
			name := chNode.Content[i].Value
			v := chNode.Content[i+1]
			env := findString(v, "envelope")
			if env == "" {
				env = "cloudevents-1.0"
			}
			guar := findString(v, "guaranteed")
			if guar == "" {
				guar = "outbox"
			}
			ext.Channels[name] = Channel{
				Name:       name,
				Kind:       findString(v, "kind"),
				Envelope:   env,
				Guaranteed: guar,
			}
		}
	}

	if slicesNode := findMappingValue(node, "slices"); slicesNode != nil && slicesNode.Kind == yaml.MappingNode {
		for i := 0; i < len(slicesNode.Content); i += 2 {
			name := slicesNode.Content[i].Value
			sl, err := parseSliceNode(name, slicesNode.Content[i+1])
			if err != nil {
				return ext, fmt.Errorf("slice %s: %w", name, err)
			}
			ext.Slices[name] = sl
			ext.SliceOrder = append(ext.SliceOrder, name)
		}
	}

	if trgNode := findMappingValue(node, "triggers"); trgNode != nil {
		trg, err := parseTriggersNode(trgNode)
		if err != nil {
			return ext, err
		}
		ext.Triggers = trg
	}

	return ext, nil
}

func parseSliceNode(name string, node *yaml.Node) (*Slice, error) {
	key := findString(node, "key")
	if key == "" {
		key = "id"
	}
	sl := &Slice{
		Name:      name,
		Key:       key,
		Templates: findStringSlice(node, "templates"),
		Flows:     make(map[string]*FlowDefinition),
	}

	model, err := parseProjectionNode(findMappingValue(node, "model"))
	if err != nil {
		return nil, err
	}
	sl.Model = model

	if bindNode := findMappingValue(node, "binding"); bindNode != nil {
		if relNode := findMappingValue(bindNode, "relational"); relNode != nil {
			sl.Relational = parseRelationalBinding(relNode)
		} else if docNode := findMappingValue(bindNode, "document"); docNode != nil {
			docBind, err := parseDocumentBinding(docNode)
			if err != nil {
				return nil, err
			}
			sl.Document = docBind
		} else if httpNode := findMappingValue(bindNode, "http"); httpNode != nil {
			httpBind, err := parseHTTPBinding(httpNode)
			if err != nil {
				return nil, err
			}
			sl.HTTP = httpBind
		}
	}

	if stateNode := findMappingValue(node, "state"); stateNode != nil {
		sl.State = &SliceState{
			Field:    findString(stateNode, "field"),
			Initial:  findString(stateNode, "initial"),
			Terminal: findStringSlice(stateNode, "terminal"),
		}
	}

	if flowsNode := findMappingValue(node, "flows"); flowsNode != nil && flowsNode.Kind == yaml.MappingNode {
		for i := 0; i < len(flowsNode.Content); i += 2 {
			fname := flowsNode.Content[i].Value
			flow, err := parseFlowNode(fname, flowsNode.Content[i+1])
			if err != nil {
				return nil, fmt.Errorf("flow %s: %w", fname, err)
			}
			sl.Flows[fname] = flow
			sl.FlowOrder = append(sl.FlowOrder, fname)
		}
	}

	return sl, nil
}

func parseProjectionNode(node *yaml.Node) (Projection, error) {
	p := Projection{
		AddFields: make(map[string]*PortableSchema),
		Map:       make(map[string]FieldMapping),
	}
	if node == nil {
		return p, nil
	}
	p.FromSchema = findString(node, "fromSchema")
	p.Include = findStringSlice(node, "include")
	p.Exclude = findStringSlice(node, "exclude")
	p.Traits = findStringSlice(node, "traits")

	if addNode := findMappingValue(node, "addFields"); addNode != nil && addNode.Kind == yaml.MappingNode {
		for i := 0; i < len(addNode.Content); i += 2 {
			fname := addNode.Content[i].Value
			s, err := parseSchemaNode(addNode.Content[i+1])
			if err != nil {
				return p, err
			}
			p.AddFields[fname] = s
			p.AddOrder = append(p.AddOrder, fname)
		}
	}

	if mapNode := findMappingValue(node, "map"); mapNode != nil && mapNode.Kind == yaml.MappingNode {
		for i := 0; i < len(mapNode.Content); i += 2 {
			target := mapNode.Content[i].Value
			v := mapNode.Content[i+1]
			ign, _ := findBool(v, "ignore")
			var defVal any
			if dn := findMappingValue(v, "defaultValue"); dn != nil {
				defVal, _ = nodeToAny(dn)
			}
			p.Map[target] = FieldMapping{
				Target:        target,
				From:          findString(v, "from"),
				Fields:        findStringSlice(v, "fields"),
				Ignore:        ign,
				DefaultValue:  defVal,
				ConverterHook: findString(v, "converterHook"),
			}
		}
	}

	return p, nil
}

func parseRelationalBinding(node *yaml.Node) *RelationalBinding {
	pk := findString(node, "primaryKey")
	if pk == "" {
		pk = "id"
	}
	rb := &RelationalBinding{
		Table:                 findString(node, "table"),
		PrimaryKey:            pk,
		OptimisticLockEnabled: true,
		OptimisticLockColumn:  "version",
		Columns:               make(map[string]RelationalColumnRule),
		Children:              make(map[string]RelationalChildTable),
	}
	if lockNode := findMappingValue(node, "optimisticLock"); lockNode != nil {
		if lockNode.Tag == "!!bool" {
			enabled := lockNode.Value == "true"
			rb.OptimisticLockEnabled = enabled
			if !enabled {
				rb.OptimisticLockColumn = ""
			}
		} else if lockNode.Value != "" {
			rb.OptimisticLockEnabled = true
			rb.OptimisticLockColumn = lockNode.Value
		}
	}

	if colsNode := findMappingValue(node, "columns"); colsNode != nil && colsNode.Kind == yaml.MappingNode {
		for i := 0; i < len(colsNode.Content); i += 2 {
			key := colsNode.Content[i].Value
			v := colsNode.Content[i+1]
			rb.Columns[key] = RelationalColumnRule{
				Column:        findString(v, "column"),
				References:    findString(v, "references"),
				Length:        findIntPtr(v, "length"),
				Precision:     findIntPtr(v, "precision"),
				Scale:         findIntPtr(v, "scale"),
				Nullable:      findBoolPtr(v, "nullable"),
				Unique:        findBoolPtr(v, "unique"),
				ConverterHook: findString(v, "converterHook"),
			}
		}
	}

	if chNode := findMappingValue(node, "children"); chNode != nil && chNode.Kind == yaml.MappingNode {
		for i := 0; i < len(chNode.Content); i += 2 {
			key := chNode.Content[i].Value
			v := chNode.Content[i+1]
			rb.Children[key] = RelationalChildTable{
				FieldName:  key,
				Table:      findString(v, "table"),
				ForeignKey: findString(v, "foreignKey"),
				OrderBy:    findString(v, "orderBy"),
			}
			rb.ChildOrder = append(rb.ChildOrder, key)
		}
	}
	return rb
}

func parseDocumentBinding(node *yaml.Node) (*DocumentBinding, error) {
	docID := findString(node, "documentId")
	if docID == "" {
		docID = "id"
	}
	optLock := true
	if b, ok := findBool(node, "optimisticLock"); ok {
		optLock = b
	}
	sv := 1
	if p := findIntPtr(node, "schemaVersion"); p != nil {
		sv = *p
	}
	proj, err := parseProjectionNode(findMappingValue(node, "projection"))
	if err != nil {
		return nil, err
	}
	upcasters := make(map[int]string)
	if uNode := findMappingValue(node, "upcasters"); uNode != nil && uNode.Kind == yaml.MappingNode {
		for i := 0; i < len(uNode.Content); i += 2 {
			ver, err := strconv.Atoi(uNode.Content[i].Value)
			if err == nil {
				upcasters[ver] = uNode.Content[i+1].Value
			}
		}
	}
	return &DocumentBinding{
		Collection:     findString(node, "collection"),
		DocumentID:     docID,
		PartitionKey:   findString(node, "partitionKey"),
		OptimisticLock: optLock,
		SchemaVersion:  sv,
		Upcasters:      upcasters,
		TTLField:       findString(node, "ttlField"),
		Projection:     proj,
	}, nil
}

func parseHTTPBinding(node *yaml.Node) (*HTTPBinding, error) {
	hb := &HTTPBinding{
		Upstream:  findString(node, "upstream"),
		ErrorHook: findString(node, "errorHook"),
		Ops:       make(map[string]*HTTPOp),
	}
	if ttl := findString(node, "cacheTtl"); ttl != "" {
		d, err := ParseISODuration(ttl)
		if err != nil {
			return nil, err
		}
		hb.CacheTTL = d
	}
	if opsNode := findMappingValue(node, "ops"); opsNode != nil && opsNode.Kind == yaml.MappingNode {
		for i := 0; i < len(opsNode.Content); i += 2 {
			name := opsNode.Content[i].Value
			v := opsNode.Content[i+1]
			reqProj, err := parseProjectionNode(findMappingValue(v, "request"))
			if err != nil {
				return nil, err
			}
			resProj, err := parseProjectionNode(findMappingValue(v, "response"))
			if err != nil {
				return nil, err
			}
			hb.Ops[name] = &HTTPOp{
				Name:               name,
				OperationID:        findString(v, "operationId"),
				Method:             strings.ToUpper(findString(v, "method")),
				Path:               findString(v, "path"),
				IdempotencyKeyFrom: findString(v, "idempotencyKeyFrom"),
				Request:            reqProj,
				Response:           resProj,
			}
			hb.OpOrder = append(hb.OpOrder, name)
		}
	}
	return hb, nil
}

func parseFlowNode(name string, node *yaml.Node) (*FlowDefinition, error) {
	f := &FlowDefinition{
		Name:            name,
		Load:            make(map[string]LoadStep),
		On:              make(map[string]FlowOutcome),
		Decide:          findString(node, "decide"),
		OutOverrideHook: findString(node, "outOverrideHook"),
	}
	inp, err := parseProjectionNode(findMappingValue(node, "input"))
	if err != nil {
		return nil, err
	}
	f.Input = inp

	if whenNode := findMappingValue(node, "when"); whenNode != nil {
		f.When = FlowWhen{
			StateIn:       findStringSlice(whenNode, "stateIn"),
			Guards:        findStringSlice(whenNode, "guards"),
			BlockedReason: findString(whenNode, "blockedReason"),
		}
	}

	if loadNode := findMappingValue(node, "load"); loadNode != nil && loadNode.Kind == yaml.MappingNode {
		for i := 0; i < len(loadNode.Content); i += 2 {
			slot := loadNode.Content[i].Value
			v := loadNode.Content[i+1]
			req := true
			if r, ok := findBool(v, "required"); ok {
				req = r
			}
			f.Load[slot] = LoadStep{
				Slot:      slot,
				Call:      ParseFlowRef(findString(v, "call")),
				InputFrom: findString(v, "inputFrom"),
				Required:  req,
			}
			f.LoadOrder = append(f.LoadOrder, slot)
		}
	}

	if onNode := findMappingValue(node, "on"); onNode != nil && onNode.Kind == yaml.MappingNode {
		for i := 0; i < len(onNode.Content); i += 2 {
			key := onNode.Content[i].Value
			oc, err := parseOutcomeNode(onNode.Content[i+1])
			if err != nil {
				return nil, err
			}
			f.On[key] = oc
			f.OnOrder = append(f.OnOrder, key)
		}
	}

	if outNode := findMappingValue(node, "outcome"); outNode != nil {
		oc, err := parseOutcomeNode(outNode)
		if err != nil {
			return nil, err
		}
		f.Outcome = &oc
	}

	return f, nil
}

func parseOutcomeNode(node *yaml.Node) (FlowOutcome, error) {
	commit := CommitMode(findString(node, "commit"))
	if commit == "" {
		commit = CommitNone
	}
	oc := FlowOutcome{
		ToState: findString(node, "toState"),
		Mutator: findString(node, "mutator"),
		Commit:  commit,
	}
	if emitNode := findMappingValue(node, "emit"); emitNode != nil && emitNode.Kind == yaml.SequenceNode {
		for _, item := range emitNode.Content {
			ord := findString(item, "orderingKeyFrom")
			if ord == "" {
				ord = "id"
			}
			proj, err := parseProjectionNode(findMappingValue(item, "projection"))
			if err != nil {
				return oc, err
			}
			oc.Emit = append(oc.Emit, EmitStep{
				Channel:         findString(item, "channel"),
				EventType:       findString(item, "eventType"),
				OrderingKeyFrom: ord,
				Projection:      proj,
				ProjectorHook:   findString(item, "projectorHook"),
			})
		}
	}
	return oc, nil
}

func parseTriggersNode(node *yaml.Node) (Triggers, error) {
	var t Triggers
	if msgNode := findMappingValue(node, "messages"); msgNode != nil && msgNode.Kind == yaml.SequenceNode {
		for _, item := range msgNode.Content {
			idem := findString(item, "idempotentBy")
			if idem == "" {
				idem = "eventId"
			}
			res, err := parseResilience(findMappingValue(item, "resilience"))
			if err != nil {
				return t, err
			}
			tgt, err := parseTriggerTarget(findMappingValue(item, "target"))
			if err != nil {
				return t, err
			}
			t.Messages = append(t.Messages, MessageTrigger{
				ID:                findString(item, "id"),
				Channel:           findString(item, "channel"),
				EventType:         findString(item, "eventType"),
				IdempotentBy:      idem,
				Resilience:        res,
				DeadLetterChannel: findString(item, "deadLetterChannel"),
				Target:            tgt,
			})
		}
	}
	if timNode := findMappingValue(node, "timers"); timNode != nil && timNode.Kind == yaml.SequenceNode {
		for _, item := range timNode.Content {
			tgt, err := parseTriggerTarget(findMappingValue(item, "target"))
			if err != nil {
				return t, err
			}
			tt := TimerTrigger{
				ID:       findString(item, "id"),
				InStates: findStringSlice(item, "inStates"),
				AtField:  findString(item, "atField"),
				Target:   tgt,
			}
			if rawAfter := findString(item, "after"); rawAfter != "" {
				d, err := ParseISODuration(rawAfter)
				if err != nil {
					return t, fmt.Errorf("timer %s after: %w", tt.ID, err)
				}
				tt.After = d
				tt.HasAfter = true
			}
			if repNode := findMappingValue(item, "repeat"); repNode != nil {
				everyRaw := findString(repNode, "every")
				every, err := ParseISODuration(everyRaw)
				if err != nil {
					return t, fmt.Errorf("timer %s repeat.every: %w", tt.ID, err)
				}
				tt.Repeat = &TimerRepeat{
					Every:          every,
					MaxOccurrences: findIntPtr(repNode, "maxOccurrences"),
				}
			}
			t.Timers = append(t.Timers, tt)
		}
	}
	return t, nil
}

func parseTriggerTarget(node *yaml.Node) (TriggerTarget, error) {
	if node == nil {
		return TriggerTarget{}, nil
	}
	proj, err := parseProjectionNode(findMappingValue(node, "projection"))
	if err != nil {
		return TriggerTarget{}, err
	}
	return TriggerTarget{
		Flow:       ParseFlowRef(findString(node, "flow")),
		KeyFrom:    findString(node, "keyFrom"),
		Projection: proj,
	}, nil
}

func parseResilience(node *yaml.Node) (*ResiliencePolicy, error) {
	if node == nil {
		return nil, nil
	}
	timeout := 2 * time.Second
	if raw := findString(node, "timeout"); raw != "" {
		d, err := ParseISODuration(raw)
		if err != nil {
			return nil, err
		}
		timeout = d
	}
	policy := &ResiliencePolicy{Timeout: timeout}
	if retryNode := findMappingValue(node, "retry"); retryNode != nil {
		maxAttempts := 3
		if p := findIntPtr(retryNode, "maxAttempts"); p != nil {
			maxAttempts = *p
		}
		backoff := findString(retryNode, "backoff")
		if backoff == "" {
			backoff = "exponential-jitter"
		}
		initDelay := 200 * time.Millisecond
		if raw := findString(retryNode, "initialDelay"); raw != "" {
			d, err := ParseISODuration(raw)
			if err != nil {
				return nil, err
			}
			initDelay = d
		}
		policy.Retry = &RetryPolicy{
			MaxAttempts:  maxAttempts,
			Backoff:      backoff,
			InitialDelay: initDelay,
		}
	}
	return policy, nil
}

func parseSchemaNode(node *yaml.Node) (*PortableSchema, error) {
	if node == nil || node.Kind != yaml.MappingNode {
		return nil, nil
	}
	s := &PortableSchema{
		Ref:         findString(node, "$ref"),
		Format:      findString(node, "format"),
		Description: findString(node, "description"),
		Enum:        findStringSlice(node, "enum"),
		Minimum:     findFloatPtr(node, "minimum"),
		Maximum:     findFloatPtr(node, "maximum"),
		MinLength:   findIntPtr(node, "minLength"),
		MaxLength:   findIntPtr(node, "maxLength"),
		MinItems:    findIntPtr(node, "minItems"),
		MaxItems:    findIntPtr(node, "maxItems"),
		Pattern:     findString(node, "pattern"),
		Required:    findStringSlice(node, "required"),
		Properties:  make(map[string]*PortableSchema),
	}
	if ui, ok := findBool(node, "uniqueItems"); ok {
		s.UniqueItems = ui
	}
	if tNode := findMappingValue(node, "type"); tNode != nil {
		if tNode.Kind == yaml.ScalarNode {
			s.Type = tNode.Value
			if s.Type == "null" {
				s.Nullable = true
			}
		} else if tNode.Kind == yaml.SequenceNode {
			for _, elem := range tNode.Content {
				if elem.Value == "null" {
					s.Nullable = true
				} else if s.Type == "" {
					s.Type = elem.Value
				}
			}
		}
	}
	if apNode := findMappingValue(node, "additionalProperties"); apNode != nil {
		if apNode.Kind == yaml.ScalarNode && apNode.Tag == "!!bool" {
			s.AdditionalProperties = apNode.Value == "true"
		} else if apNode.Kind == yaml.MappingNode {
			apSchema, err := parseSchemaNode(apNode)
			if err != nil {
				return nil, err
			}
			s.AdditionalProperties = apSchema
		}
	}
	if itemsNode := findMappingValue(node, "items"); itemsNode != nil {
		itemSchema, err := parseSchemaNode(itemsNode)
		if err != nil {
			return nil, err
		}
		s.Items = itemSchema
	}
	if propsNode := findMappingValue(node, "properties"); propsNode != nil && propsNode.Kind == yaml.MappingNode {
		for i := 0; i < len(propsNode.Content); i += 2 {
			pName := propsNode.Content[i].Value
			ps, err := parseSchemaNode(propsNode.Content[i+1])
			if err != nil {
				return nil, err
			}
			s.Properties[pName] = ps
			s.PropertyOrder = append(s.PropertyOrder, pName)
		}
	}
	if pExt := findMappingValue(node, "x-portloom"); pExt != nil {
		s.FromPath = findString(pExt, "from")
		s.ConverterHook = findString(pExt, "converterHook")
		if fNode := findMappingValue(pExt, "filter"); fNode != nil {
			s.Filter = &FilterRule{
				Field:         findString(fNode, "field"),
				Op:            findString(fNode, "op"),
				PredicateHook: findString(fNode, "predicateHook"),
			}
		}
	}
	return s, nil
}

func parseUpstreamFile(path string) (*UpstreamDocument, error) {
	data, err := os.ReadFile(path)
	if err != nil {
		return nil, err
	}
	var rootNode yaml.Node
	if err := yaml.Unmarshal(data, &rootNode); err != nil {
		return nil, err
	}
	if rootNode.Kind != yaml.DocumentNode || len(rootNode.Content) == 0 {
		return nil, fmt.Errorf("empty upstream yaml %s", path)
	}
	up := &UpstreamDocument{
		OperationsByID:   make(map[string]UpstreamOperation),
		ComponentSchemas: make(map[string]*PortableSchema),
	}
	if pathsNode := findMappingValue(rootNode.Content[0], "paths"); pathsNode != nil && pathsNode.Kind == yaml.MappingNode {
		for i := 0; i < len(pathsNode.Content); i += 2 {
			p := pathsNode.Content[i].Value
			item := pathsNode.Content[i+1]
			if item.Kind != yaml.MappingNode {
				continue
			}
			for j := 0; j < len(item.Content); j += 2 {
				m := strings.ToUpper(item.Content[j].Value)
				opNode := item.Content[j+1]
				if opID := findString(opNode, "operationId"); opID != "" {
					up.OperationsByID[opID] = UpstreamOperation{
						OperationID: opID,
						Method:      m,
						Path:        p,
					}
				}
			}
		}
	}
	if compNode := findMappingValue(rootNode.Content[0], "components"); compNode != nil {
		if schemasNode := findMappingValue(compNode, "schemas"); schemasNode != nil && schemasNode.Kind == yaml.MappingNode {
			for i := 0; i < len(schemasNode.Content); i += 2 {
				name := schemasNode.Content[i].Value
				s, err := parseSchemaNode(schemasNode.Content[i+1])
				if err != nil {
					return nil, err
				}
				up.ComponentSchemas[name] = s
			}
		}
	}
	return up, nil
}

func parsePathOperation(
	pathPattern string,
	method string,
	opNode *yaml.Node,
	opExtNode *yaml.Node,
	sharedParams map[string]*PortableSchema,
	globalSecNode *yaml.Node,
	doc *Document,
) (PathOperation, error) {
	rawAny, _ := nodeToAny(opNode)
	rawOp, _ := rawAny.(map[string]any)

	keyParam := findString(opExtNode, "keyParam")
	if keyParam == "" {
		keyParam = "id"
	}
	maxPage := 100
	if p := findIntPtr(opExtNode, "maxPageSize"); p != nil {
		maxPage = *p
	}
	incAllowed, _ := findBool(opExtNode, "includeAllowedFlows")

	var defSort *DefaultSort
	if dsNode := findMappingValue(opExtNode, "defaultSort"); dsNode != nil {
		dir := strings.ToUpper(findString(dsNode, "direction"))
		if dir == "" {
			dir = "ASC"
		}
		defSort = &DefaultSort{Field: findString(dsNode, "field"), Direction: dir}
	}

	op := PathOperation{
		Path:        pathPattern,
		Method:      method,
		OperationID: findString(opNode, "operationId"),
		Binding: OperationBinding{
			Flow:                ParseFlowRef(findString(opExtNode, "flow")),
			KeyParam:            keyParam,
			MaxPageSize:         maxPage,
			DefaultSort:         defSort,
			IncludeAllowedFlows: incAllowed,
		},
		SuccessStatus:       200,
		PathParamSchemas:    make(map[string]*PortableSchema),
		RawOperation:        rawOp,
		SearchFilterSchemas: make(map[string]*PortableSchema),
	}

	for k, v := range sharedParams {
		op.PathParamSchemas[k] = v
	}
	for k, v := range parsePathParams(findMappingValue(opNode, "parameters")) {
		op.PathParamSchemas[k] = v
	}

	// Security scopes
	secNode := findMappingValue(opNode, "security")
	if secNode == nil {
		secNode = globalSecNode
	}
	if secNode != nil && secNode.Kind == yaml.SequenceNode && len(secNode.Content) > 0 {
		op.HasSecurity = true
		for _, req := range secNode.Content {
			if req.Kind != yaml.MappingNode {
				continue
			}
			for i := 0; i < len(req.Content); i += 2 {
				scopesNode := req.Content[i+1]
				if scopesNode.Kind == yaml.SequenceNode {
					for _, sn := range scopesNode.Content {
						op.RequiredScopes = append(op.RequiredScopes, sn.Value)
					}
				}
			}
		}
	}

	// Request body schema ref & required
	if rbNode := findMappingValue(opNode, "requestBody"); rbNode != nil {
		req, _ := findBool(rbNode, "required")
		op.RequestRequired = req
		if contentNode := findMappingValue(rbNode, "content"); contentNode != nil {
			if jsonNode := findMappingValue(contentNode, "application/json"); jsonNode != nil {
				if schemaNode := findMappingValue(jsonNode, "schema"); schemaNode != nil {
					op.RequestSchemaRef = findString(schemaNode, "$ref")
				}
			}
		}
	}

	// Success status & response schema ref
	if respNode := findMappingValue(opNode, "responses"); respNode != nil && respNode.Kind == yaml.MappingNode {
		var statuses []int
		statusNodes := make(map[int]*yaml.Node)
		for i := 0; i < len(respNode.Content); i += 2 {
			code, err := strconv.Atoi(respNode.Content[i].Value)
			if err == nil && code >= 200 && code < 300 {
				statuses = append(statuses, code)
				statusNodes[code] = respNode.Content[i+1]
			}
		}
		if len(statuses) > 0 {
			sort.Ints(statuses)
			op.SuccessStatus = statuses[0]
			sn := statusNodes[op.SuccessStatus]
			if contentNode := findMappingValue(sn, "content"); contentNode != nil {
				if jsonNode := findMappingValue(contentNode, "application/json"); jsonNode != nil {
					if schemaNode := findMappingValue(jsonNode, "schema"); schemaNode != nil {
						op.ResponseSchemaRef = findString(schemaNode, "$ref")
					}
				}
			}
		}
	}

	// Search filter schemas (when request schema defines properties)
	if op.RequestSchemaRef != "" {
		if reqSchema := doc.ResolveSchemaRef(op.RequestSchemaRef); reqSchema != nil {
			for propName, ps := range reqSchema.Properties {
				op.SearchFilterSchemas[propName] = ps
			}
		}
	}

	return op, nil
}

func parsePathParams(paramsNode *yaml.Node) map[string]*PortableSchema {
	out := make(map[string]*PortableSchema)
	if paramsNode == nil || paramsNode.Kind != yaml.SequenceNode {
		return out
	}
	for _, p := range paramsNode.Content {
		if findString(p, "in") != "path" {
			continue
		}
		name := findString(p, "name")
		if name == "" {
			continue
		}
		s, err := parseSchemaNode(findMappingValue(p, "schema"))
		if err == nil && s != nil {
			out[name] = s
		}
	}
	return out
}

func findMappingValue(node *yaml.Node, key string) *yaml.Node {
	if node == nil || node.Kind != yaml.MappingNode {
		return nil
	}
	for i := 0; i < len(node.Content); i += 2 {
		if node.Content[i].Value == key {
			return node.Content[i+1]
		}
	}
	return nil
}

func findString(node *yaml.Node, key string) string {
	v := findMappingValue(node, key)
	if v == nil || v.Kind != yaml.ScalarNode || v.Tag == "!!null" {
		return ""
	}
	return v.Value
}

func findBool(node *yaml.Node, key string) (bool, bool) {
	v := findMappingValue(node, key)
	if v == nil || v.Kind != yaml.ScalarNode || v.Tag == "!!null" {
		return false, false
	}
	if v.Value == "true" {
		return true, true
	}
	if v.Value == "false" {
		return false, true
	}
	return false, false
}

func findBoolPtr(node *yaml.Node, key string) *bool {
	b, ok := findBool(node, key)
	if !ok {
		return nil
	}
	return &b
}

func findIntPtr(node *yaml.Node, key string) *int {
	v := findMappingValue(node, key)
	if v == nil || v.Kind != yaml.ScalarNode || v.Tag == "!!null" {
		return nil
	}
	n, err := strconv.Atoi(v.Value)
	if err != nil {
		return nil
	}
	return &n
}

func findFloatPtr(node *yaml.Node, key string) *float64 {
	v := findMappingValue(node, key)
	if v == nil || v.Kind != yaml.ScalarNode || v.Tag == "!!null" {
		return nil
	}
	f, err := strconv.ParseFloat(v.Value, 64)
	if err != nil {
		return nil
	}
	return &f
}

func findStringSlice(node *yaml.Node, key string) []string {
	v := findMappingValue(node, key)
	if v == nil || v.Kind != yaml.SequenceNode {
		return nil
	}
	out := make([]string, 0, len(v.Content))
	for _, elem := range v.Content {
		out = append(out, elem.Value)
	}
	return out
}

func nodeToAny(node *yaml.Node) (any, error) {
	var v any
	if err := node.Decode(&v); err != nil {
		return nil, err
	}
	return normalizeJSONValue(v), nil
}

func normalizeJSONValue(v any) any {
	switch x := v.(type) {
	case map[any]any:
		m := make(map[string]any, len(x))
		for k, val := range x {
			m[fmt.Sprint(k)] = normalizeJSONValue(val)
		}
		return m
	case map[string]any:
		m := make(map[string]any, len(x))
		for k, val := range x {
			m[k] = normalizeJSONValue(val)
		}
		return m
	case []any:
		arr := make([]any, len(x))
		for i, val := range x {
			arr[i] = normalizeJSONValue(val)
		}
		return arr
	default:
		return v
	}
}

func asMap(v any) map[string]any {
	m, _ := v.(map[string]any)
	return m
}

func asString(v any) string {
	s, _ := v.(string)
	return s
}
