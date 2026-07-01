import { describe, expect, it } from "vitest";
import { validateToolArgs } from "../../src/ai/tool-arg-validator.js";

describe("validateToolArgs", () => {
  describe("browser_navigate", () => {
    it("returns an error for empty args", () => {
      const result = validateToolArgs("browser_navigate", {});
      expect(result).not.toBeNull();
      expect(result).toMatch(/browser_navigate requires/);
      expect(result).toMatch(/url/);
    });

    it("returns an error when url is an empty string", () => {
      const result = validateToolArgs("browser_navigate", { url: "  " });
      expect(result).not.toBeNull();
    });

    it("accepts a well-formed url", () => {
      expect(validateToolArgs("browser_navigate", { url: "https://example.com" })).toBeNull();
    });
  });

  describe("browser_search", () => {
    it("rejects empty args", () => {
      expect(validateToolArgs("browser_search", {})).toMatch(/browser_search requires/);
    });

    it("rejects missing query", () => {
      expect(validateToolArgs("browser_search", { query: "" })).toMatch(/browser_search requires/);
    });

    it("accepts a non-empty query", () => {
      expect(validateToolArgs("browser_search", { query: "latest news" })).toBeNull();
    });
  });

  describe("browser_interact", () => {
    it("rejects empty args with guidance to call browser_analyze_page first", () => {
      const result = validateToolArgs("browser_interact", {});
      expect(result).toMatch(/browser_interact requires/);
      expect(result).toMatch(/browser_analyze_page/);
      expect(result).toMatch(/interactives\[\]/);
    });

    it("rejects click without target", () => {
      const result = validateToolArgs("browser_interact", { action: "click" });
      expect(result).toMatch(/click/);
      expect(result).toMatch(/target/);
    });

    it("rejects type without value", () => {
      const result = validateToolArgs("browser_interact", { action: "type", target: "#q" });
      expect(result).toMatch(/value/);
    });

    it("rejects press without key", () => {
      const result = validateToolArgs("browser_interact", { action: "press", target: "body" });
      expect(result).toMatch(/key/);
    });

    it("allows scroll without target", () => {
      expect(validateToolArgs("browser_interact", { action: "scroll" })).toBeNull();
    });

    it("accepts a well-formed click", () => {
      expect(
        validateToolArgs("browser_interact", { action: "click", target: "li.card a" }),
      ).toBeNull();
    });

    it("accepts a well-formed type", () => {
      expect(
        validateToolArgs("browser_interact", {
          action: "type",
          target: "input[name=q]",
          value: "hello",
        }),
      ).toBeNull();
    });
  });

  describe("browser_evaluate_js", () => {
    it("rejects empty args", () => {
      expect(validateToolArgs("browser_evaluate_js", {})).toMatch(/browser_evaluate_js requires/);
    });

    it("accepts a script", () => {
      expect(validateToolArgs("browser_evaluate_js", { script: "document.title" })).toBeNull();
    });
  });

  describe("browser_extract_section", () => {
    it("rejects empty args", () => {
      expect(validateToolArgs("browser_extract_section", {})).toMatch(
        /browser_extract_section requires/,
      );
    });

    it("accepts a selectors array", () => {
      expect(
        validateToolArgs("browser_extract_section", { selectors: [".article-list", "#main"] }),
      ).toBeNull();
    });

    it("rejects a `section` string (common LLM mistake) with a targeted repair message", () => {
      const msg = validateToolArgs("browser_extract_section", { section: "main" });
      expect(msg).toMatch(/requires "selectors"/);
      expect(msg).toMatch(/you passed section=/);
    });

    it("rejects an empty selectors array", () => {
      expect(
        validateToolArgs("browser_extract_section", { selectors: [] }),
      ).toMatch(/non-empty array/);
    });

    it("rejects selectors with empty or non-string entries", () => {
      expect(
        validateToolArgs("browser_extract_section", { selectors: ["   "] }),
      ).toMatch(/non-empty CSS selector strings/);
      expect(
        validateToolArgs("browser_extract_section", { selectors: [123 as unknown as string] }),
      ).toMatch(/non-empty CSS selector strings/);
    });
  });

  describe("unknown / non-guarded tools", () => {
    it("returns null for browser_get_content (no required args)", () => {
      expect(validateToolArgs("browser_get_content", {})).toBeNull();
    });

    it("returns null for browser_analyze_page (no required args)", () => {
      expect(validateToolArgs("browser_analyze_page", {})).toBeNull();
    });

    it("returns null for the `complete` action (validated elsewhere)", () => {
      expect(validateToolArgs("complete", {})).toBeNull();
    });

    it("returns null for an unknown tool name", () => {
      expect(validateToolArgs("totally_made_up_tool", {})).toBeNull();
    });
  });
});
