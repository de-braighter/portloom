package dev.portloom.examples.orders;

import dev.portloom.e2e.engine.PortloomE2eConfig;
import dev.portloom.e2e.harness.TestOidcJwtIssuer;
import dev.portloom.e2e.harness.UpstreamHttpStubServer;
import dev.portloom.e2e.junit.PortloomE2eJUnit;
import dev.portloom.e2e.model.E2eManifest;
import dev.portloom.e2e.parser.E2eManifestLoader;
import org.junit.jupiter.api.AfterAll;
import org.junit.jupiter.api.BeforeAll;
import org.junit.jupiter.api.DynamicTest;
import org.junit.jupiter.api.TestFactory;

import java.io.BufferedReader;
import java.io.IOException;
import java.io.InputStreamReader;
import java.lang.reflect.Method;
import java.nio.charset.StandardCharsets;
import java.nio.file.Files;
import java.nio.file.Path;
import java.sql.Connection;
import java.sql.DriverManager;
import java.util.List;
import java.util.concurrent.CompletableFuture;
import java.util.concurrent.TimeUnit;
import java.util.stream.Stream;

import static org.junit.jupiter.api.Assertions.assertTrue;

/**
 * Polyglot architecture proof: executes the EXACT unchanged {@code orders.openapi.yaml}
 * and ALL 21 Black-Box E2E tests synthesized from the unchanged {@code orders.e2e.portloom.yaml}
 * against the compiled native Rust binary ({@code rust/bin/orders-rust.exe}) over real TCP HTTP,
 * real RS256 JWKS verification, real outbound upstream stubs, the isolated {@code /__portloom/*}
 * Test-Control-Port, and shared H2 PgServer relational storage probes.
 */
class OrdersRustPolyglotBlackBoxE2ETest {

    private static final String DB_NAME = "portloom_rust_polyglot_e2e";
    private static final String JDBC_URL = "jdbc:h2:mem:" + DB_NAME + ";DB_CLOSE_DELAY=-1;MODE=PostgreSQL;DATABASE_TO_LOWER=TRUE";
    private static final E2eManifestLoader LOADER = new E2eManifestLoader();
    private static final E2eManifest MANIFEST = LOADER.loadClasspath("orders.e2e.portloom.yaml");

    private static TestOidcJwtIssuer jwtIssuer;
    private static UpstreamHttpStubServer stubServer;
    private static Connection keepAliveConn;
    private static Object pgServer;
    private static Process rustProcess;
    private static String httpBaseUrl;
    private static String controlBaseUrl;
    private static final StringBuilder stderrLog = new StringBuilder();

    @BeforeAll
    static void startPolyglotEnvironment() throws Exception {
        // 1. Keep in-memory H2 DB alive and expose it over PostgreSQL wire protocol (PgServer).
        keepAliveConn = DriverManager.getConnection(JDBC_URL, "sa", "");
        Class<?> serverClass = Class.forName("org.h2.tools.Server");
        Method createPg = serverClass.getMethod("createPgServer", String[].class);
        pgServer = createPg.invoke(null, (Object) new String[]{
                "-pgPort", "0",
                "-ifNotExists",
                "-key", DB_NAME, "mem:" + DB_NAME
        });
        serverClass.getMethod("start").invoke(pgServer);
        int pgPort = (int) serverClass.getMethod("getPort").invoke(pgServer);

        // 2. Start embedded RS256 OIDC/JWKS issuer and upstream HTTP stub server.
        jwtIssuer = new TestOidcJwtIssuer();
        stubServer = new UpstreamHttpStubServer(MANIFEST.contract());

        // 3. Locate compiled native orders-rust.exe binary and unchanged orders.openapi.yaml.
        Path moduleDir = Path.of("").toAbsolutePath();
        Path repoRoot = moduleDir.getParent();
        Path rustBinary = repoRoot.resolve("rust").resolve("bin").resolve(isWindows() ? "orders-rust.exe" : "orders-rust");
        Path specFile = moduleDir.resolve("src").resolve("main").resolve("resources").resolve("orders.openapi.yaml");
        if (!Files.isRegularFile(rustBinary)) {
            buildRustBinary(repoRoot.resolve("rust"), rustBinary);
        }

        // 4. Spawn native Rust process speaking PostgreSQL wire protocol to H2 PgServer.
        String pgDsn = "postgres://sa:@127.0.0.1:" + pgPort + "/" + DB_NAME + "?sslmode=disable";
        ProcessBuilder pb = new ProcessBuilder(
                rustBinary.toString(),
                "-spec", specFile.toString(),
                "-addr", "127.0.0.1:0",
                "-db-driver", "postgres",
                "-db-dsn", pgDsn,
                "-test-control=true",
                "-test-control-host", "127.0.0.1",
                "-test-control-port", "0",
                "-security=true",
                "-jwks-url", jwtIssuer.jwksUrl(),
                "-customer-url", stubServer.baseUrl(),
                "-scoring-url", stubServer.baseUrl()
        );
        rustProcess = pb.start();

        Thread stderrDrainer = new Thread(() -> {
            try (BufferedReader err = new BufferedReader(
                    new InputStreamReader(rustProcess.getErrorStream(), StandardCharsets.UTF_8))) {
                String line;
                while ((line = err.readLine()) != null) {
                    synchronized (stderrLog) {
                        stderrLog.append(line).append(System.lineSeparator());
                    }
                }
            } catch (IOException ignored) {
                // Process closed
            }
        }, "portloom-rust-stderr-drainer");
        stderrDrainer.setDaemon(true);
        stderrDrainer.start();

        CompletableFuture<Void> ready = new CompletableFuture<>();
        Thread stdoutDrainer = new Thread(() -> {
            try (BufferedReader out = new BufferedReader(
                    new InputStreamReader(rustProcess.getInputStream(), StandardCharsets.UTF_8))) {
                String line;
                while ((line = out.readLine()) != null) {
                    if (line.startsWith("PORTLOOM_HTTP_URL=")) {
                        httpBaseUrl = line.substring("PORTLOOM_HTTP_URL=".length()).trim();
                    } else if (line.startsWith("PORTLOOM_CONTROL_URL=")) {
                        controlBaseUrl = line.substring("PORTLOOM_CONTROL_URL=".length()).trim();
                    }
                    if (!ready.isDone() && httpBaseUrl != null && controlBaseUrl != null) {
                        ready.complete(null);
                    }
                }
            } catch (IOException ignored) {
                // Process closed
            } finally {
                if (!ready.isDone()) {
                    ready.complete(null);
                }
            }
        }, "portloom-rust-stdout-drainer");
        stdoutDrainer.setDaemon(true);
        stdoutDrainer.start();

        try {
            ready.get(15, TimeUnit.SECONDS);
        } catch (Exception ex) {
            throw new IllegalStateException("orders-rust failed to start. stderr:\n" + dumpStderr(), ex);
        }
        if (httpBaseUrl == null || controlBaseUrl == null) {
            throw new IllegalStateException("orders-rust exited before printing URLs. stderr:\n" + dumpStderr());
        }
    }

    @AfterAll
    static void stopPolyglotEnvironment() throws Exception {
        if (rustProcess != null) {
            rustProcess.destroyForcibly();
            rustProcess.waitFor(5, TimeUnit.SECONDS);
        }
        if (jwtIssuer != null) {
            jwtIssuer.close();
        }
        if (stubServer != null) {
            stubServer.close();
        }
        if (pgServer != null) {
            pgServer.getClass().getMethod("stop").invoke(pgServer);
        }
        if (keepAliveConn != null) {
            keepAliveConn.close();
        }
    }

    @TestFactory
    Stream<DynamicTest> ordersRustBlackBoxE2eSuite() {
        List<String> coverageGaps = LOADER.verifyWitnessCoverage(MANIFEST);
        assertTrue(coverageGaps.isEmpty(), () -> "Witness coverage gaps: " + coverageGaps);

        PortloomE2eConfig config = PortloomE2eConfig.builder(MANIFEST, httpBaseUrl)
                .controlUrl(controlBaseUrl)
                .dbUrl(JDBC_URL)
                .dbCredentials("sa", "")
                .jwtIssuer(jwtIssuer)
                .stubServer(stubServer)
                .securityEnabled(true)
                .build();
        return PortloomE2eJUnit.dynamicTests(config);
    }

    private static void buildRustBinary(Path rustDir, Path target) throws Exception {
        Files.createDirectories(target.getParent());
        Path homeCargo = Path.of(
                System.getProperty("user.home", ""),
                ".cargo",
                "bin",
                isWindows() ? "cargo.exe" : "cargo");
        String cargo = Files.isRegularFile(homeCargo) ? homeCargo.toString() : "cargo";
        Process p = new ProcessBuilder(cargo, "build", "--release")
                .directory(rustDir.toFile())
                .inheritIO()
                .start();
        int exit = p.waitFor();
        if (exit != 0) {
            throw new IllegalStateException("cargo build --release failed with exit code " + exit);
        }
        Path built = rustDir.resolve("target").resolve("release").resolve(isWindows() ? "orders-rust.exe" : "orders-rust");
        Files.copy(built, target, java.nio.file.StandardCopyOption.REPLACE_EXISTING);
    }

    private static boolean isWindows() {
        return System.getProperty("os.name", "").toLowerCase().contains("win");
    }

    private static String dumpStderr() {
        synchronized (stderrLog) {
            return stderrLog.toString();
        }
    }
}
