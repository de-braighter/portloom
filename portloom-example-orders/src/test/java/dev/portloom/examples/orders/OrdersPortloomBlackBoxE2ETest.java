package dev.portloom.examples.orders;

import dev.portloom.e2e.engine.PortloomE2eConfig;
import dev.portloom.e2e.harness.TestOidcJwtIssuer;
import dev.portloom.e2e.harness.UpstreamHttpStubServer;
import dev.portloom.e2e.junit.PortloomE2eJUnit;
import dev.portloom.e2e.model.E2eManifest;
import dev.portloom.e2e.parser.E2eManifestLoader;
import dev.portloom.spring.PortloomTestControlServer;
import org.junit.jupiter.api.AfterAll;
import org.junit.jupiter.api.DynamicTest;
import org.junit.jupiter.api.TestFactory;
import org.springframework.beans.factory.annotation.Autowired;
import org.springframework.boot.test.context.SpringBootTest;
import org.springframework.boot.test.web.server.LocalServerPort;
import org.springframework.test.context.DynamicPropertyRegistry;
import org.springframework.test.context.DynamicPropertySource;

import java.util.List;
import java.util.stream.Stream;

import static org.junit.jupiter.api.Assertions.assertTrue;

/**
 * Full language-neutral Black-Box API E2E suite running over real TCP HTTP, real RS256 JWKS verification,
 * real outbound {@code java.net.http.HttpClient} upstream stubs, the isolated {@code /__portloom/*}
 * Test-Control-Port, and direct external JDBC storage probes — driven 100% by {@code orders.e2e.portloom.yaml}.
 */
@SpringBootTest(
        classes = OrdersApplication.class,
        webEnvironment = SpringBootTest.WebEnvironment.RANDOM_PORT)
class OrdersPortloomBlackBoxE2ETest {

    private static final String JDBC_URL = "jdbc:h2:mem:portloom_blackbox_e2e;DB_CLOSE_DELAY=-1";
    private static final E2eManifestLoader LOADER = new E2eManifestLoader();
    private static final E2eManifest MANIFEST = LOADER.loadClasspath("orders.e2e.portloom.yaml");
    private static final TestOidcJwtIssuer JWT_ISSUER = new TestOidcJwtIssuer();
    private static final UpstreamHttpStubServer STUB_SERVER = new UpstreamHttpStubServer(MANIFEST.contract());

    @DynamicPropertySource
    static void registerE2eProperties(DynamicPropertyRegistry registry) {
        registry.add("spring.datasource.url", () -> JDBC_URL);
        registry.add("spring.datasource.driver-class-name", () -> "org.h2.Driver");
        registry.add("spring.datasource.username", () -> "sa");
        registry.add("spring.datasource.password", () -> "");
        registry.add("portloom.spec-location", () -> "classpath:orders.openapi.yaml");
        registry.add("portloom.base-package", () -> "dev.portloom.examples.orders");
        registry.add("portloom.auto-create-schema", () -> "true");
        registry.add("portloom.test-control.enabled", () -> "true");
        registry.add("portloom.security.enabled", () -> "true");
        registry.add("portloom.security.jwks-url", JWT_ISSUER::jwksUrl);
        registry.add("portloom.upstreams.customerService.base-url", STUB_SERVER::baseUrl);
        registry.add("portloom.upstreams.scoringPartner.base-url", STUB_SERVER::baseUrl);
    }

    @AfterAll
    static void stopHarnessServers() {
        JWT_ISSUER.close();
        STUB_SERVER.close();
    }

    @LocalServerPort
    private int serverPort;

    @Autowired
    private PortloomTestControlServer controlServer;

    @TestFactory
    Stream<DynamicTest> ordersBlackBoxE2eSuite() {
        List<String> coverageGaps = LOADER.verifyWitnessCoverage(MANIFEST);
        assertTrue(coverageGaps.isEmpty(), () -> "Witness coverage gaps: " + coverageGaps);

        PortloomE2eConfig config = PortloomE2eConfig.builder(MANIFEST, "http://127.0.0.1:" + serverPort)
                .controlUrl(controlServer.baseUrl())
                .dbUrl(JDBC_URL)
                .dbCredentials("sa", "")
                .jwtIssuer(JWT_ISSUER)
                .stubServer(STUB_SERVER)
                .securityEnabled(true)
                .build();
        return PortloomE2eJUnit.dynamicTests(config);
    }
}
