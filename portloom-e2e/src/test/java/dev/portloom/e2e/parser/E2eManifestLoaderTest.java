package dev.portloom.e2e.parser;

import dev.portloom.e2e.model.E2eManifest;
import org.junit.jupiter.api.Test;
import org.junit.jupiter.api.io.TempDir;

import java.nio.file.Files;
import java.nio.file.Path;
import java.util.List;

import static org.junit.jupiter.api.Assertions.assertEquals;
import static org.junit.jupiter.api.Assertions.assertThrows;
import static org.junit.jupiter.api.Assertions.assertTrue;

class E2eManifestLoaderTest {

    @Test
    void validatesSchemaResolvesFixtureInheritanceAndDetectsMissingWitnesses(@TempDir Path tempDir) throws Exception {
        String minimalOpenApi = """
                openapi: 3.1.0
                info: { title: Mini Order, version: 1.0.0 }
                x-portloom:
                  version: "1.0"
                  slices:
                    order:
                      model: { fromSchema: OrderDto }
                      state: { field: status, initial: DRAFT, terminal: [DONE, REJECTED] }
                      flows:
                        create:
                          when: { guards: [order-valid] }
                          outcome: { toState: DRAFT, commit: insert }
                        finish:
                          when: { stateIn: [DRAFT] }
                          decide: finish-check
                          on:
                            OK: { toState: DONE, commit: update }
                            NO: { toState: REJECTED, commit: update }
                paths:
                  /orders:
                    post:
                      operationId: createOrder
                      x-portloom: { flow: order.create }
                      responses:
                        "201": { description: Created }
                components:
                  schemas:
                    OrderDto:
                      type: object
                      properties:
                        id: { type: string, format: uuid }
                        status: { type: string }
                """;
        Files.writeString(tempDir.resolve("openapi.yaml"), minimalOpenApi);

        String incompleteManifest = """
                version: "1.0"
                contract: ./openapi.yaml
                fixtures:
                  baseOrder: { currency: "EUR", amount: "100.00" }
                  smallOrder: { from: baseOrder, amount: "20.00" }
                witnesses:
                  guards:
                    order-valid:
                      pass: { input: smallOrder }
                      fail: { input: baseOrder }
                  decisions:
                    finish-check:
                      OK: { input: smallOrder }
                """;
        Path manifestFile = tempDir.resolve("e2e.portloom.yaml");
        Files.writeString(manifestFile, incompleteManifest);

        E2eManifestLoader loader = new E2eManifestLoader();
        E2eManifest parsed = loader.loadFile(manifestFile);

        assertEquals("EUR", parsed.fixtures().get("smallOrder").get("currency").asText());
        assertEquals("20.00", parsed.fixtures().get("smallOrder").get("amount").asText());

        List<String> gaps = loader.verifyWitnessCoverage(parsed);
        assertEquals(1, gaps.size());
        assertTrue(gaps.getFirst().contains("finish-check#NO"));

        // Schema violation: mutually exclusive call + advanceClock on the same step must fail Draft 2020-12 schema
        String badSchemaYaml = """
                version: "1.0"
                contract: ./openapi.yaml
                scenarios:
                  broken:
                    steps:
                      - call: order.create
                        advanceClock: PT1H
                """;
        Path badFile = tempDir.resolve("bad.e2e.portloom.yaml");
        Files.writeString(badFile, badSchemaYaml);
        assertThrows(IllegalArgumentException.class, () -> loader.loadFile(badFile));
    }
}
