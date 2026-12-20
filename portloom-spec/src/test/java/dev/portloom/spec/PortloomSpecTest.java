package dev.portloom.spec;

import com.fasterxml.jackson.databind.JsonNode;
import dev.portloom.spec.export.MermaidStateDiagramGenerator;
import dev.portloom.spec.export.OpenApiSanitizer;
import dev.portloom.spec.model.PortloomDocument;
import dev.portloom.spec.parser.PortloomSpecParser;
import dev.portloom.spec.validation.OutcomeExhaustivenessChecker;
import dev.portloom.spec.validation.PortloomSpecValidator;
import dev.portloom.spec.validation.ValidationReport;
import org.junit.jupiter.api.Test;

import java.util.Set;

import static org.junit.jupiter.api.Assertions.assertEquals;
import static org.junit.jupiter.api.Assertions.assertFalse;
import static org.junit.jupiter.api.Assertions.assertThrows;
import static org.junit.jupiter.api.Assertions.assertTrue;

class PortloomSpecTest {

    private final PortloomSpecParser parser = new PortloomSpecParser();
    private final PortloomSpecValidator validator = new PortloomSpecValidator();

    private enum SampleOutcome { APPROVED, REJECTED }

    @Test
    void validatesMinimalFourPrimitiveSpecAndExportsCleanOpenApiAndMermaid() {
        String yaml = """
                openapi: 3.1.0
                info:
                  title: Tickets API
                  version: 1.0.0
                x-portloom:
                  version: "1.0"
                  channels:
                    tickets: { kind: event-stream, guaranteed: outbox }
                  slices:
                    ticket:
                      templates: [crud.read]
                      model:
                        fromSchema: TicketDto
                      state:
                        field: status
                        initial: OPEN
                        terminal: [CLOSED]
                      flows:
                        open:
                          outcome: { toState: OPEN, commit: insert }
                        close:
                          when: { stateIn: [OPEN] }
                          outcome:
                            toState: CLOSED
                            commit: update
                            emit: [{ channel: tickets, eventType: ticket.closed.v1, projection: { fromSchema: TicketEventDto } }]
                paths:
                  /api/tickets/{id}:
                    get:
                      operationId: getTicket
                      x-portloom: { flow: ticket.read, includeAllowedFlows: true }
                      responses:
                        "200":
                          description: OK
                          content:
                            application/json:
                              schema: { $ref: "#/components/schemas/TicketDto" }
                components:
                  schemas:
                    TicketDto:
                      type: object
                      required: [id, status]
                      properties:
                        id: { type: string, format: uuid }
                        status: { type: string, enum: [OPEN, CLOSED] }
                    TicketEventDto:
                      type: object
                      properties:
                        ticketId: { type: string, format: uuid, x-portloom: { from: id } }
                """;

        PortloomDocument doc = parser.parseString(yaml, null);
        ValidationReport report = validator.validate(doc);
        assertTrue(report.isValid(), report::format);

        JsonNode sanitized = OpenApiSanitizer.sanitize(doc);
        assertFalse(sanitized.toString().contains("x-portloom"));

        String mermaid = MermaidStateDiagramGenerator.generate(
                doc.extension().slices().get("ticket"),
                doc.extension().triggers().timers());
        assertTrue(mermaid.contains("stateDiagram-v2"));
        assertTrue(mermaid.contains("OPEN --> CLOSED"));
        assertTrue(mermaid.contains("CLOSED --> [*]"));
    }

    @Test
    void detectsAllSemanticInvariantsOnFourPrimitiveModel() {
        String brokenYaml = """
                openapi: 3.1.0
                info:
                  title: Broken API
                  version: 1.0.0
                x-portloom:
                  version: "1.0"
                  types:
                    Secret:
                      type: object
                      properties:
                        code: { type: string }
                  upstreams:
                    billing:
                      resilience:
                        retry: { maxAttempts: 3, backoff: exponential }
                  slices:
                    billingClient:
                      model:
                        fromSchema: "#/x-portloom/types/Secret"
                      binding:
                        http:
                          upstream: billing
                          ops:
                            charge:
                              method: POST
                              path: /charges
                    item:
                      model:
                        fromSchema: ItemDto
                      state:
                        field: status
                        initial: NEW
                        terminal: [DONE]
                      flows:
                        create:
                          outcome: { toState: NEW, commit: insert }
                        orphan:
                          when: { stateIn: [GHOST] }
                          outcome: { toState: STUCK, commit: update }
                  triggers:
                    timers:
                      - id: bad-timer
                        inStates: [NEW]
                        atField: label
                        target: { flow: item.orphan }
                components:
                  schemas:
                    ItemDto:
                      type: object
                      properties:
                        id: { type: string, format: uuid }
                        label: { type: string }
                        status: { type: string, enum: [NEW, GHOST, STUCK, DONE] }
                        leaked: { $ref: "#/x-portloom/types/Secret" }
                """;

        PortloomDocument doc = parser.parseString(brokenYaml, null);
        ValidationReport report = validator.validate(doc);
        assertFalse(report.isValid());
        assertTrue(report.hasCode("INV2_FSM_UNREACHABLE_STATE"), report::format);
        assertTrue(report.hasCode("INV2_FSM_DEAD_END_STATE"), report::format);
        assertTrue(report.hasCode("INV3_TIMER_INVALID_STATE"), report::format);
        assertTrue(report.hasCode("INV3_TIMER_INVALID_AT_FIELD_FORMAT"), report::format);
        assertTrue(report.hasCode("INV5_RETRY_REQUIRES_IDEMPOTENCY_KEY"), report::format);
        assertTrue(report.hasCode("INV6_PUBLIC_SCHEMA_LEAK"), report::format);

        assertEquals(0, assertThrows(IllegalStateException.class, () ->
                OutcomeExhaustivenessChecker.verify("item", "decide", SampleOutcome.class, Set.of("APPROVED"))).getSuppressed().length);
    }
}
