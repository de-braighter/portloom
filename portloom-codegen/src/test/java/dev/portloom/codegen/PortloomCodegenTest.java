package dev.portloom.codegen;

import dev.portloom.spec.model.PortloomDocument;
import dev.portloom.spec.parser.PortloomSpecParser;
import org.junit.jupiter.api.Test;
import org.junit.jupiter.api.io.TempDir;

import java.io.IOException;
import java.nio.file.Files;
import java.nio.file.Path;

import static org.junit.jupiter.api.Assertions.assertEquals;
import static org.junit.jupiter.api.Assertions.assertFalse;
import static org.junit.jupiter.api.Assertions.assertTrue;

class PortloomCodegenTest {

    @Test
    void generatesRecordsTypedHooksAndHonorsCodeWinsOverGenerator(@TempDir Path tempDir) throws IOException {
        String yaml = """
                openapi: 3.1.0
                info:
                  title: Sample
                  version: 1.0.0
                x-portloom:
                  version: "1.0"
                  types:
                    Money:
                      type: object
                      required: [amount, currency]
                      properties:
                        amount: { type: string, format: decimal }
                        currency: { type: string }
                  slices:
                    invoice:
                      model:
                        fromSchema: InvoiceDto
                        exclude: [amount, currency]
                        addFields:
                          total: { $ref: "#/x-portloom/types/Money" }
                        map:
                          total: { fields: [amount, currency], converterHook: money-wire-converter }
                      state:
                        field: status
                        initial: OPEN
                        terminal: [PAID]
                      flows:
                        create:
                          when: { guards: [invoice-positive] }
                          outcome: { toState: OPEN, commit: insert }
                        pay:
                          when: { stateIn: [OPEN] }
                          decide: settle-invoice
                          on:
                            PAID: { toState: PAID, commit: update }
                components:
                  schemas:
                    InvoiceDto:
                      type: object
                      required: [id, status, amount, currency]
                      properties:
                        id: { type: string, format: uuid }
                        status: { type: string, enum: [OPEN, PAID] }
                        amount: { type: string, format: decimal }
                        currency: { type: string }
                """;

        Path srcDir = tempDir.resolve("src/main/java");
        Path outDir = tempDir.resolve("target/generated-sources");
        Path handwrittenMoney = srcDir.resolve("com/example/types/Money.java");
        Files.createDirectories(handwrittenMoney.getParent());
        Files.writeString(handwrittenMoney, "package com.example.types; public record Money(String raw) {}");

        PortloomDocument doc = new PortloomSpecParser().parseString(yaml, null);
        CodegenResult result = new JavaCodeGenerator().generate(
                doc, new CodegenConfig("com.example", srcDir, outDir));

        assertTrue(result.skippedHandwritten().contains("com.example.types.Money"));
        assertFalse(Files.exists(outDir.resolve("com/example/types/Money.java")));

        Path invoiceModel = outDir.resolve("com/example/model/Invoice.java");
        assertTrue(Files.exists(invoiceModel));
        String invoiceCode = Files.readString(invoiceModel);
        assertTrue(invoiceCode.contains("withStatus("));
        assertTrue(invoiceCode.contains("java.util.UUID id"));
        assertTrue(invoiceCode.contains("com.example.types.Money total"));

        String converterCode = Files.readString(outDir.resolve("com/example/hooks/MoneyWireConverter.java"));
        assertTrue(converterCode.contains("record Fields(java.math.BigDecimal amount, String currency)"));
        assertTrue(converterCode.contains("BiDirectionalConverter<MoneyWireConverter.Fields, com.example.types.Money>"));

        String deciderCode = Files.readString(outDir.resolve("com/example/hooks/SettleInvoiceDecider.java"));
        assertTrue(deciderCode.contains("enum Outcome"));
        assertTrue(deciderCode.contains("PAID"));

        String guardCode = Files.readString(outDir.resolve("com/example/hooks/InvoicePositiveGuard.java"));
        assertTrue(guardCode.contains("extends Guard<com.example.model.Invoice>"));
        assertEquals(1, result.skippedHandwritten().size());
    }
}
