package dev.subscriptionmeter;

import java.net.URI;
import java.util.HashSet;
import org.junit.jupiter.api.Test;
import tools.jackson.databind.json.JsonMapper;
import static org.assertj.core.api.Assertions.assertThat;

class ConnectorCatalogTest {
    @Test void catalogHasSafeIdsAndHttpsEndpoints() throws Exception {
        var ids = new HashSet<String>();
        try (var input = getClass().getResourceAsStream("/connectors.json")) {
            var catalog = JsonMapper.builder().build().readTree(input);
            assertThat(catalog.isArray()).isTrue();
            for (var entry : catalog) {
                String id = entry.get("id").asString();
                assertThat(id).matches("[a-z0-9]+(-[a-z0-9]+)*").hasSizeLessThanOrEqualTo(60);
                assertThat(ids.add(id)).as(id).isTrue();
                https(entry.get("docsUrl").asString());
                assertThat(entry.has("url")).isNotEqualTo(entry.has("regions"));
                if (entry.has("url")) {
                    https(entry.get("url").asString());
                } else {
                    int defaults = 0;
                    var regions = new HashSet<String>();
                    for (var region : entry.get("regions")) {
                        assertThat(regions.add(region.get("id").asString())).isTrue();
                        https(region.get("url").asString());
                        if (region.path("default").asBoolean(false)) defaults++;
                    }
                    assertThat(defaults).as(id).isOne();
                }
            }
        }
        assertThat(ids).hasSize(18).doesNotContain("claude-docs");
    }

    private void https(String url) {
        URI uri = URI.create(url);
        assertThat(uri.getScheme()).isEqualTo("https");
        assertThat(uri.getHost()).isNotBlank();
        assertThat(uri.getUserInfo()).isNull();
    }
}
