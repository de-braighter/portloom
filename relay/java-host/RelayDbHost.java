import com.sun.net.httpserver.HttpExchange;
import com.sun.net.httpserver.HttpServer;
import org.h2.tools.Server;

import java.io.IOException;
import java.io.OutputStream;
import java.math.BigDecimal;
import java.net.InetSocketAddress;
import java.nio.charset.StandardCharsets;
import java.sql.Connection;
import java.sql.DriverManager;
import java.sql.ResultSet;
import java.sql.ResultSetMetaData;
import java.sql.SQLException;
import java.sql.Statement;
import java.util.List;
import java.util.Locale;

/**
 * Shared relational H2 database host exposing PostgreSQL wire protocol (PgServer)
 * for Go/Rust/Python/Node backends, TCP JDBC (TcpServer) for Java Spring Boot,
 * and a loopback-only JSON SQL inspection endpoint for the Portloom Relay Runner.
 */
public final class RelayDbHost {

    private static final List<String> SHARED_DDL = List.of(
            """
            CREATE TABLE IF NOT EXISTS portloom_outbox (
                event_id VARCHAR(128) PRIMARY KEY,
                channel VARCHAR(128) NOT NULL,
                event_type VARCHAR(255) NOT NULL,
                ordering_key VARCHAR(255),
                correlation_id VARCHAR(255),
                traceparent VARCHAR(255),
                occurred_at TIMESTAMP NOT NULL,
                payload_type VARCHAR(512),
                payload_json TEXT NOT NULL,
                published BOOLEAN NOT NULL DEFAULT FALSE,
                attempts INTEGER NOT NULL DEFAULT 0,
                dead_letter BOOLEAN NOT NULL DEFAULT FALSE,
                dead_letter_reason VARCHAR(1024)
            )
            """,
            """
            CREATE TABLE IF NOT EXISTS portloom_inbox (
                subscription_id VARCHAR(128) NOT NULL,
                idempotency_key VARCHAR(255) NOT NULL,
                processed_at TIMESTAMP NOT NULL,
                PRIMARY KEY (subscription_id, idempotency_key)
            )
            """,
            """
            CREATE TABLE IF NOT EXISTS portloom_timers (
                timer_id VARCHAR(128) PRIMARY KEY,
                slice_name VARCHAR(128) NOT NULL,
                aggregate_id VARCHAR(255) NOT NULL,
                aggregate_id_type VARCHAR(512),
                timer_name VARCHAR(128) NOT NULL,
                flow_name VARCHAR(128) NOT NULL,
                in_states VARCHAR(1024) NOT NULL,
                due_at TIMESTAMP NOT NULL,
                repeat_every VARCHAR(64),
                max_occurrences INTEGER,
                occurrences_fired INTEGER NOT NULL DEFAULT 0,
                cancelled BOOLEAN NOT NULL DEFAULT FALSE,
                completed BOOLEAN NOT NULL DEFAULT FALSE
            )
            """,
            """
            CREATE TABLE IF NOT EXISTS orders (
                id UUID PRIMARY KEY,
                customer_id UUID,
                status VARCHAR(255),
                tenant_id UUID,
                total_amount DECIMAL(19, 2),
                total_currency VARCHAR(3),
                version BIGINT NOT NULL DEFAULT 0
            )
            """,
            """
            CREATE TABLE IF NOT EXISTS order_lines (
                order_id UUID NOT NULL,
                position INTEGER,
                product_id UUID,
                quantity INTEGER
            )
            """
    );

    public static void main(String[] args) throws Exception {
        String dbName = args.length > 0 && !args[0].isBlank() ? args[0].trim() : "portloom_relay";
        String jdbcMemUrl = "jdbc:h2:mem:" + dbName
                + ";DB_CLOSE_DELAY=-1;MODE=PostgreSQL;DATABASE_TO_LOWER=TRUE;LOCK_TIMEOUT=10000";

        Class.forName("org.h2.Driver");
        Connection keepAlive = DriverManager.getConnection(jdbcMemUrl, "sa", "");
        initializeSchema(keepAlive);

        Server pgServer = Server.createPgServer(
                "-pgPort", "0",
                "-ifNotExists",
                "-key", dbName, "mem:" + dbName);
        pgServer.start();
        int pgPort = pgServer.getPort();

        Server tcpServer = Server.createTcpServer(
                "-tcpPort", "0",
                "-ifNotExists",
                "-key", dbName, "mem:" + dbName);
        tcpServer.start();
        int tcpPort = tcpServer.getPort();

        HttpServer httpServer = HttpServer.create(new InetSocketAddress("127.0.0.1", 0), 0);
        httpServer.createContext("/__relay/query", exchange -> handleQuery(exchange, jdbcMemUrl));
        httpServer.createContext("/__relay/reset", exchange -> handleReset(exchange, jdbcMemUrl));
        httpServer.createContext("/__relay/health", exchange -> writeJson(exchange, 200, "{\"ok\":true}"));
        httpServer.start();
        int sqlPort = httpServer.getAddress().getPort();

        String tcpJdbcUrl = "jdbc:h2:tcp://127.0.0.1:" + tcpPort + "/" + dbName
                + ";MODE=PostgreSQL;DATABASE_TO_LOWER=TRUE";
        String pgDsn = "postgres://sa:@127.0.0.1:" + pgPort + "/" + dbName + "?sslmode=disable";

        System.out.println("PORTLOOM_DB_NAME=" + dbName);
        System.out.println("PORTLOOM_DB_PG_PORT=" + pgPort);
        System.out.println("PORTLOOM_DB_TCP_PORT=" + tcpPort);
        System.out.println("PORTLOOM_DB_JDBC_URL=" + tcpJdbcUrl);
        System.out.println("PORTLOOM_DB_PG_DSN=" + pgDsn);
        System.out.println("PORTLOOM_DB_SQL_URL=http://127.0.0.1:" + sqlPort);
        System.out.flush();

        Runtime.getRuntime().addShutdownHook(new Thread(() -> {
            httpServer.stop(0);
            tcpServer.stop();
            pgServer.stop();
            try {
                keepAlive.close();
            } catch (SQLException ignored) {
                // Closing during JVM shutdown
            }
        }));

        // Exit cleanly when parent runner closes stdin.
        byte[] buf = new byte[64];
        while (System.in.read(buf) != -1) {
            // Drain keepalive stdin
        }
    }

    private static void initializeSchema(Connection conn) throws SQLException {
        try (Statement stmt = conn.createStatement()) {
            for (String ddl : SHARED_DDL) {
                stmt.execute(ddl);
            }
        }
    }

    private static void handleQuery(HttpExchange exchange, String jdbcUrl) throws IOException {
        if (!"POST".equalsIgnoreCase(exchange.getRequestMethod())) {
            writeJson(exchange, 405, "{\"error\":\"Method Not Allowed\"}");
            return;
        }
        String sql = new String(exchange.getRequestBody().readAllBytes(), StandardCharsets.UTF_8).trim();
        if (sql.isEmpty()) {
            writeJson(exchange, 400, "{\"error\":\"Empty SQL statement\"}");
            return;
        }
        String upper = sql.toUpperCase(Locale.ROOT);
        if (!upper.startsWith("SELECT") && !upper.startsWith("WITH") && !upper.startsWith("SHOW")) {
            writeJson(exchange, 400, "{\"error\":\"Only read-only SELECT/WITH/SHOW queries are permitted\"}");
            return;
        }
        try (Connection conn = DriverManager.getConnection(jdbcUrl, "sa", "");
             Statement stmt = conn.createStatement();
             ResultSet rs = stmt.executeQuery(sql)) {
            writeJson(exchange, 200, resultSetToJson(rs));
        } catch (SQLException ex) {
            writeJson(exchange, 400, "{\"error\":" + jsonString(ex.getMessage()) + "}");
        }
    }

    private static void handleReset(HttpExchange exchange, String jdbcUrl) throws IOException {
        if (!"POST".equalsIgnoreCase(exchange.getRequestMethod())) {
            writeJson(exchange, 405, "{\"error\":\"Method Not Allowed\"}");
            return;
        }
        try (Connection conn = DriverManager.getConnection(jdbcUrl, "sa", "");
             Statement stmt = conn.createStatement()) {
            stmt.executeUpdate("DELETE FROM order_lines");
            stmt.executeUpdate("DELETE FROM orders");
            stmt.executeUpdate("DELETE FROM portloom_timers");
            stmt.executeUpdate("DELETE FROM portloom_inbox");
            stmt.executeUpdate("DELETE FROM portloom_outbox");
            writeJson(exchange, 200, "{\"reset\":true}");
        } catch (SQLException ex) {
            writeJson(exchange, 500, "{\"error\":" + jsonString(ex.getMessage()) + "}");
        }
    }

    private static String resultSetToJson(ResultSet rs) throws SQLException {
        ResultSetMetaData meta = rs.getMetaData();
        int colCount = meta.getColumnCount();
        StringBuilder sb = new StringBuilder();
        sb.append("{\"rows\":[");
        boolean firstRow = true;
        while (rs.next()) {
            if (!firstRow) {
                sb.append(',');
            }
            firstRow = false;
            sb.append('{');
            for (int i = 1; i <= colCount; i++) {
                if (i > 1) {
                    sb.append(',');
                }
                String name = meta.getColumnLabel(i).toLowerCase(Locale.ROOT);
                sb.append(jsonString(name)).append(':').append(jsonValue(rs.getObject(i)));
            }
            sb.append('}');
        }
        sb.append("]}");
        return sb.toString();
    }

    private static String jsonValue(Object val) {
        if (val == null) {
            return "null";
        }
        if (val instanceof Boolean b) {
            return b ? "true" : "false";
        }
        if (val instanceof BigDecimal bd) {
            return jsonString(bd.toPlainString());
        }
        if (val instanceof Number n) {
            return n.toString();
        }
        return jsonString(val.toString());
    }

    private static String jsonString(String raw) {
        if (raw == null) {
            return "null";
        }
        StringBuilder sb = new StringBuilder(raw.length() + 2);
        sb.append('"');
        for (int i = 0; i < raw.length(); i++) {
            char c = raw.charAt(i);
            switch (c) {
                case '"' -> sb.append("\\\"");
                case '\\' -> sb.append("\\\\");
                case '\b' -> sb.append("\\b");
                case '\f' -> sb.append("\\f");
                case '\n' -> sb.append("\\n");
                case '\r' -> sb.append("\\r");
                case '\t' -> sb.append("\\t");
                default -> {
                    if (c < 0x20) {
                        sb.append(String.format("\\u%04x", (int) c));
                    } else {
                        sb.append(c);
                    }
                }
            }
        }
        sb.append('"');
        return sb.toString();
    }

    private static void writeJson(HttpExchange exchange, int status, String body) throws IOException {
        byte[] bytes = body.getBytes(StandardCharsets.UTF_8);
        exchange.getResponseHeaders().set("Content-Type", "application/json");
        exchange.sendResponseHeaders(status, bytes.length);
        try (OutputStream os = exchange.getResponseBody()) {
            os.write(bytes);
        }
    }
}
