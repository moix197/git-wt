import { describe, it, expect } from "vitest";
import { rewritePorts } from "../../src/core/ports.js";
import {
  DEFAULT_PORTS_CONFIG,
  SAMPLE_ENV_CONTENT,
  SAMPLE_ENV_WITH_URLS,
} from "../helpers/fixtures.js";

describe("core/ports", () => {
  describe("rewritePorts", () => {
    it("rewrites PORT and WS_PORT with correct offset", () => {
      const result = rewritePorts(SAMPLE_ENV_CONTENT, 1, DEFAULT_PORTS_CONFIG);
      expect(result).toContain("PORT=3100");
      expect(result).toContain("WS_PORT=4101");
    });

    it("does not rewrite vars not in envVars list", () => {
      const result = rewritePorts(SAMPLE_ENV_CONTENT, 1, DEFAULT_PORTS_CONFIG);
      // DATABASE_URL and REDIS_URL should be untouched
      expect(result).toContain("DATABASE_URL=postgres://localhost:5432/mydb");
      expect(result).toContain("REDIS_URL=redis://localhost:6379");
    });

    it("applies correct offset for multiple worktrees", () => {
      const result2 = rewritePorts(SAMPLE_ENV_CONTENT, 2, DEFAULT_PORTS_CONFIG);
      expect(result2).toContain("PORT=3200");
      expect(result2).toContain("WS_PORT=4201");

      const result3 = rewritePorts(SAMPLE_ENV_CONTENT, 3, DEFAULT_PORTS_CONFIG);
      expect(result3).toContain("PORT=3300");
      expect(result3).toContain("WS_PORT=4301");
    });

    it("handles custom increment", () => {
      const config = { ...DEFAULT_PORTS_CONFIG, increment: 10 };
      const result = rewritePorts(SAMPLE_ENV_CONTENT, 1, config);
      expect(result).toContain("PORT=3010");
      expect(result).toContain("WS_PORT=4011");
    });

    it("returns unchanged content when no matching vars found", () => {
      const content = "FOO=bar\nBAZ=123\n";
      const result = rewritePorts(content, 1, DEFAULT_PORTS_CONFIG);
      expect(result).toBe(content);
    });

    it("handles empty envVars list", () => {
      const config = { ...DEFAULT_PORTS_CONFIG, envVars: [] };
      const result = rewritePorts(SAMPLE_ENV_CONTENT, 1, config);
      expect(result).toBe(SAMPLE_ENV_CONTENT);
    });

    it("ignores urlEnvVars when undefined (backward compat)", () => {
      const result = rewritePorts(SAMPLE_ENV_WITH_URLS, 1, DEFAULT_PORTS_CONFIG);
      // WS_PORT is numeric and listed → bumped; URLs left untouched
      expect(result).toContain("WS_PORT=4101");
      expect(result).toContain("REALTIME_URL=http://localhost:4001");
    });
  });

  describe("rewritePorts — urlEnvVars", () => {
    const config = {
      ...DEFAULT_PORTS_CONFIG,
      urlEnvVars: ["REALTIME_URL", "NEXT_PUBLIC_REALTIME_WS_URL"],
    };

    it("bumps the :port embedded in a URL by offset*increment", () => {
      const result = rewritePorts(SAMPLE_ENV_WITH_URLS, 1, config);
      expect(result).toContain("REALTIME_URL=http://localhost:4101");
    });

    it("rewrites multiple URL vars in one pass", () => {
      const result = rewritePorts(SAMPLE_ENV_WITH_URLS, 1, config);
      expect(result).toContain("REALTIME_URL=http://localhost:4101");
      expect(result).toContain("NEXT_PUBLIC_REALTIME_WS_URL=ws://localhost:4101");
    });

    it("preserves scheme and trailing path", () => {
      const withPath = "API_URL=http://localhost:3000/api/cb\n";
      const result = rewritePorts(withPath, 1, {
        ...DEFAULT_PORTS_CONFIG,
        urlEnvVars: ["API_URL"],
      });
      expect(result).toBe("API_URL=http://localhost:3100/api/cb\n");
    });

    it("leaves URL vars not listed in urlEnvVars untouched", () => {
      const result = rewritePorts(SAMPLE_ENV_WITH_URLS, 1, config);
      expect(result).toContain("GMAIL_REDIRECT_URI=http://localhost:3000/api/cb");
    });

    it("applies correct offset for multiple worktrees", () => {
      const result = rewritePorts(SAMPLE_ENV_WITH_URLS, 2, config);
      expect(result).toContain("REALTIME_URL=http://localhost:4201");
    });
  });
});
