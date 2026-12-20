import dev.portloom.examples.orders.OrdersApplication;
import dev.portloom.spring.PortloomTestControlServer;
import org.springframework.boot.SpringApplication;
import org.springframework.boot.web.context.WebServerApplicationContext;
import org.springframework.context.ConfigurableApplicationContext;

/**
 * Thin launcher around the unchanged {@link OrdersApplication} that prints the same
 * PORTLOOM_HTTP_URL and PORTLOOM_CONTROL_URL readiness lines emitted by Go/Rust/Python/Node backends.
 */
public final class RelayJavaBackendLauncher {

    public static void main(String[] args) {
        ConfigurableApplicationContext ctx = SpringApplication.run(OrdersApplication.class, args);
        if (ctx instanceof WebServerApplicationContext webCtx) {
            int httpPort = webCtx.getWebServer().getPort();
            System.out.println("PORTLOOM_HTTP_URL=http://127.0.0.1:" + httpPort);
        }
        if (ctx.containsBean("portloomTestControlServer")) {
            PortloomTestControlServer ctrl = ctx.getBean(PortloomTestControlServer.class);
            System.out.println("PORTLOOM_CONTROL_URL=" + ctrl.baseUrl());
        }
        System.out.flush();
    }
}
