package dev.portloom.examples.orders;

import com.fasterxml.jackson.databind.ObjectMapper;
import dev.portloom.runtime.spi.HttpBindingInvoker;
import dev.portloom.spring.JdkHttpBindingInvoker;
import org.junit.jupiter.api.Nested;
import org.junit.jupiter.api.Test;
import org.springframework.beans.factory.annotation.Autowired;
import org.springframework.boot.test.autoconfigure.web.servlet.AutoConfigureMockMvc;
import org.springframework.boot.test.context.SpringBootTest;
import org.springframework.http.HttpHeaders;
import org.springframework.http.MediaType;
import org.springframework.test.web.servlet.MockMvc;

import javax.crypto.Mac;
import javax.crypto.spec.SecretKeySpec;
import java.nio.charset.StandardCharsets;
import java.time.Instant;
import java.util.Base64;
import java.util.List;
import java.util.Map;

import static org.hamcrest.Matchers.contains;
import static org.junit.jupiter.api.Assertions.assertInstanceOf;
import static org.springframework.test.web.servlet.request.MockMvcRequestBuilders.get;
import static org.springframework.test.web.servlet.request.MockMvcRequestBuilders.options;
import static org.springframework.test.web.servlet.request.MockMvcRequestBuilders.post;
import static org.springframework.test.web.servlet.result.MockMvcResultMatchers.header;
import static org.springframework.test.web.servlet.result.MockMvcResultMatchers.jsonPath;
import static org.springframework.test.web.servlet.result.MockMvcResultMatchers.status;

@SpringBootTest(
        classes = OrdersApplication.class,
        properties = "spring.datasource.url=jdbc:h2:mem:portloom_orders_app_test;DB_CLOSE_DELAY=-1")
@AutoConfigureMockMvc
class OrdersApplicationIntegrationTest {

    @Autowired
    private MockMvc mockMvc;

    @Test
    void servesSeededCustomersOrdersAuthAndCorsForAngularUi() throws Exception {
        mockMvc.perform(get("/api/public/system-status"))
                .andExpect(status().isOk())
                .andExpect(jsonPath("$.maintenanceActive").value(false));

        mockMvc.perform(options("/api/orders/search")
                        .header(HttpHeaders.ORIGIN, "http://localhost:4200")
                        .header(HttpHeaders.ACCESS_CONTROL_REQUEST_METHOD, "POST"))
                .andExpect(status().isOk())
                .andExpect(header().string(HttpHeaders.ACCESS_CONTROL_ALLOW_ORIGIN, "http://localhost:4200"));

        mockMvc.perform(post("/api/customers/search")
                        .contentType(MediaType.APPLICATION_JSON)
                        .content("{\"name\":\"acme\"}"))
                .andExpect(status().isOk())
                .andExpect(jsonPath("$.totalElements").value(1))
                .andExpect(jsonPath("$.items[0].customerNumber").value("CUST-1001"));

        mockMvc.perform(get("/api/orders/{id}", OrdersApplication.ORDER_DRAFT))
                .andExpect(status().isOk())
                .andExpect(jsonPath("$.status").value("DRAFT"))
                .andExpect(jsonPath("$._allowedFlows", contains("submitOrder", "cancelOrder")));

        mockMvc.perform(post("/api/auth/login")
                        .contentType(MediaType.APPLICATION_JSON)
                        .content("{\"email\":\"mfa@portloom.dev\",\"password\":\"demo1234\"}"))
                .andExpect(status().isOk())
                .andExpect(jsonPath("$.step").value("MFA_REQUIRED"));

        mockMvc.perform(post("/api/auth/mfa/verify")
                        .contentType(MediaType.APPLICATION_JSON)
                        .content("{\"code\":\"123456\"}"))
                .andExpect(status().isOk())
                .andExpect(jsonPath("$.actor.displayName").value("Jordan Vance (MFA)"));
    }

    @Nested
    @SpringBootTest(
            classes = OrdersApplication.class,
            properties = {
                    "spring.datasource.url=jdbc:h2:mem:portloom_orders_secured_app_test;DB_CLOSE_DELAY=-1",
                    "portloom.security.enabled=true",
                    "portloom.security.hmac-secret=test-hmac-secret-32-bytes-minimum!!",
                    "portloom.upstreams.customerService.base-url=http://127.0.0.1:65530"
            })
    @AutoConfigureMockMvc
    class SecuredModeHardeningTest {

        private static final String SECRET = "test-hmac-secret-32-bytes-minimum!!";

        @Autowired
        private MockMvc securedMvc;

        @Autowired
        private ObjectMapper objectMapper;

        @Autowired
        private HttpBindingInvoker httpBindingInvoker;

        @Test
        void disablesDemoLoginProtectsComposerEndpointsEnforcesTenantClaimAndKeepsRealJdkUpstreamInvoker() throws Exception {
            assertInstanceOf(JdkHttpBindingInvoker.class, httpBindingInvoker);

            // 1. Demo login & MFA endpoints return 404 DEMO_AUTH_DISABLED when security=true
            securedMvc.perform(post("/api/auth/login")
                            .contentType(MediaType.APPLICATION_JSON)
                            .content("{\"email\":\"user@portloom.dev\",\"password\":\"demo1234\"}"))
                    .andExpect(status().isNotFound())
                    .andExpect(jsonPath("$.errorCode").value("DEMO_AUTH_DISABLED"));

            securedMvc.perform(post("/api/auth/mfa/verify")
                            .contentType(MediaType.APPLICATION_JSON)
                            .content("{\"code\":\"123456\"}"))
                    .andExpect(status().isNotFound())
                    .andExpect(jsonPath("$.errorCode").value("DEMO_AUTH_DISABLED"));

            // 2. Composer endpoints enforce 401 without Bearer token, 403 on insufficient scope, 200 with contract scope
            securedMvc.perform(post("/api/composer/change-sets/search")
                            .contentType(MediaType.APPLICATION_JSON)
                            .content("{}"))
                    .andExpect(status().isUnauthorized())
                    .andExpect(jsonPath("$.errorCode").value("AUTHENTICATION_REQUIRED"));

            String readOnlyToken = signToken(Map.of(
                    "sub", "u-reader",
                    "tenantId", OrdersApplication.DEMO_TENANT.toString(),
                    "scopes", List.of("orders:read"),
                    "exp", Instant.now().plusSeconds(300).getEpochSecond()));

            securedMvc.perform(post("/api/composer/change-sets/search")
                            .header(HttpHeaders.AUTHORIZATION, "Bearer " + readOnlyToken)
                            .contentType(MediaType.APPLICATION_JSON)
                            .content("{}"))
                    .andExpect(status().isOk())
                    .andExpect(jsonPath("$.totalElements").value(4));

            securedMvc.perform(post("/api/composer/change-sets/lead-statement/judge")
                            .header(HttpHeaders.AUTHORIZATION, "Bearer " + readOnlyToken))
                    .andExpect(status().isForbidden())
                    .andExpect(jsonPath("$.errorCode").value("INSUFFICIENT_SCOPE"));

            securedMvc.perform(post("/api/composer/change-sets/lead-statement/promote")
                            .header(HttpHeaders.AUTHORIZATION, "Bearer " + readOnlyToken))
                    .andExpect(status().isForbidden())
                    .andExpect(jsonPath("$.errorCode").value("INSUFFICIENT_SCOPE"));

            // 3. Missing tenantId claim on order route returns 403 TENANT_CLAIM_REQUIRED
            String noTenantToken = signToken(Map.of(
                    "sub", "u-notenant",
                    "scopes", List.of("orders:read"),
                    "exp", Instant.now().plusSeconds(300).getEpochSecond()));

            securedMvc.perform(get("/api/orders/{id}", OrdersApplication.ORDER_DRAFT)
                            .header(HttpHeaders.AUTHORIZATION, "Bearer " + noTenantToken))
                    .andExpect(status().isForbidden())
                    .andExpect(jsonPath("$.errorCode").value("TENANT_CLAIM_REQUIRED"));
        }

        private String signToken(Map<String, Object> claims) throws Exception {
            String h64 = Base64.getUrlEncoder().withoutPadding()
                    .encodeToString(objectMapper.writeValueAsBytes(Map.of("alg", "HS256", "typ", "JWT")));
            String p64 = Base64.getUrlEncoder().withoutPadding()
                    .encodeToString(objectMapper.writeValueAsBytes(claims));
            Mac mac = Mac.getInstance("HmacSHA256");
            mac.init(new SecretKeySpec(SECRET.getBytes(StandardCharsets.UTF_8), "HmacSHA256"));
            String s64 = Base64.getUrlEncoder().withoutPadding()
                    .encodeToString(mac.doFinal((h64 + "." + p64).getBytes(StandardCharsets.US_ASCII)));
            return h64 + "." + p64 + "." + s64;
        }
    }
}
