package dev.portloom.e2e.cli;

import dev.portloom.e2e.engine.E2eCase;
import dev.portloom.e2e.engine.PortloomE2eConfig;
import dev.portloom.e2e.engine.PortloomE2eEngine;
import dev.portloom.e2e.harness.TestOidcJwtIssuer;
import dev.portloom.e2e.harness.UpstreamHttpStubServer;
import dev.portloom.e2e.model.E2eManifest;
import dev.portloom.e2e.parser.E2eManifestLoader;

import java.nio.file.Path;
import java.util.List;

/**
 * Language-neutral CLI entrypoint executing {@code e2e.portloom.yaml} against any running HTTP service
 * (Java, TypeScript, Rust, Go, C#, Python).
 */
public final class PortloomE2eCli {

    private PortloomE2eCli() {}

    public static void main(String[] args) {
        Path manifestPath = null;
        String baseUrl = null;
        String controlUrl = null;
        String dbUrl = null;
        String dbUser = "sa";
        String dbPassword = "";
        boolean verifyOnly = false;
        boolean securityEnabled = true;

        for (int i = 0; i < args.length; i++) {
            switch (args[i]) {
                case "--manifest" -> manifestPath = Path.of(args[++i]);
                case "--base-url" -> baseUrl = args[++i];
                case "--control-url" -> controlUrl = args[++i];
                case "--db-url" -> dbUrl = args[++i];
                case "--db-user" -> dbUser = args[++i];
                case "--db-password" -> dbPassword = args[++i];
                case "--verify-coverage" -> verifyOnly = true;
                case "--no-security" -> securityEnabled = false;
                default -> throw new IllegalArgumentException("Unknown CLI flag: " + args[i]);
            }
        }

        if (manifestPath == null) {
            System.err.println("Usage: PortloomE2eCli --manifest <e2e.portloom.yaml> [--verify-coverage] [--base-url <url>] [--control-url <url>] [--db-url <jdbc>]");
            System.exit(2);
        }

        E2eManifestLoader loader = new E2eManifestLoader();
        E2eManifest manifest = loader.loadFile(manifestPath);
        List<String> coverageGaps = loader.verifyWitnessCoverage(manifest);
        if (!coverageGaps.isEmpty()) {
            System.err.println("Witness coverage gaps detected:");
            coverageGaps.forEach(g -> System.err.println("  - " + g));
            System.exit(1);
        }
        if (verifyOnly) {
            System.out.println("OK: Schema valid and 100% HookId witness coverage verified.");
            return;
        }
        if (baseUrl == null) {
            System.err.println("--base-url is required unless --verify-coverage is set");
            System.exit(2);
        }

        try (TestOidcJwtIssuer issuer = new TestOidcJwtIssuer();
             UpstreamHttpStubServer stubServer = new UpstreamHttpStubServer(manifest.contract())) {
            PortloomE2eConfig config = PortloomE2eConfig.builder(manifest, baseUrl)
                    .controlUrl(controlUrl)
                    .dbUrl(dbUrl)
                    .dbCredentials(dbUser, dbPassword)
                    .jwtIssuer(issuer)
                    .stubServer(stubServer)
                    .securityEnabled(securityEnabled)
                    .build();
            List<E2eCase> suite = new PortloomE2eEngine(config).buildSuite();
            int passed = 0;
            int failed = 0;
            for (E2eCase c : suite) {
                try {
                    c.executable().run();
                    passed++;
                    System.out.println("PASS " + c.displayName());
                } catch (Throwable ex) {
                    failed++;
                    System.err.println("FAIL " + c.displayName() + " -> " + ex.getMessage());
                }
            }
            System.out.println("Summary: " + passed + " passed, " + failed + " failed.");
            if (failed > 0) {
                System.exit(1);
            }
        }
    }
}
