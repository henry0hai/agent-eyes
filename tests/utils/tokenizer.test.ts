import { describe, expect, it } from "vitest";
import { getModelProfile, estimateTokens } from "../../src/utils/tokenizer.js";
import { isRestrictedScript, getRestrictedScriptWarnings } from "../../src/utils/script-security.js";

describe("tokenizer", () => {
  it("estimates tokens based on character count", () => {
    const text = "hello world";
    const tokens = estimateTokens(text);
    expect(tokens).toBeGreaterThan(0);
  });

  it("returns model profiles by name", () => {
    const deepSeek = getModelProfile("deep-seek");
    expect(deepSeek.contextLimit).toBe(8000);
    expect(deepSeek.recommendedMaxContent).toBe(4000);

    const llama = getModelProfile("llama2");
    expect(llama.contextLimit).toBe(4096);

    const def = getModelProfile("default");
    expect(def.contextLimit).toBe(16000);
  });

  it("defaults to default profile when name is unknown", () => {
    const profile = getModelProfile("unknown");
    expect(profile.name).toBe(getModelProfile("default").name);
  });
});

describe("script-security", () => {
  it("detects dangerous patterns", () => {
    expect(isRestrictedScript("document.cookie")).toBe(true);
    expect(isRestrictedScript("new Function('return 1')()")).toBe(true);
    expect(isRestrictedScript("new WebSocket('ws://...')")).toBe(true);
    expect(isRestrictedScript("location.href = '...'")).toBe(true);
    expect(isRestrictedScript("location.replace('...')")).toBe(true);
    expect(isRestrictedScript("navigator.credentials.get()")).toBe(true);
    expect(isRestrictedScript("eval('1+1')")).toBe(true);
  });

  it("allows fetch() (needed for AJAX endpoint discovery in booking workflows)", () => {
    expect(isRestrictedScript("return fetch('/api').then(r => r.json())")).toBe(false);
    expect(isRestrictedScript("return await fetch('/en/ajaxschedule/xyz').then(r=>r.json())")).toBe(false);
  });

  it("does NOT falsely block the lowercase `function` keyword (IIFEs, callbacks, etc.)", () => {
    // Regression: /Function\(/i previously matched the `function(` keyword,
    // blocking legitimate IIFE wrappers like `(function(){...})()`.
    expect(isRestrictedScript("(function(){ return 1; })()")).toBe(false);
    expect(isRestrictedScript("return [1,2,3].map(function(n){ return n*2; })")).toBe(false);
    expect(isRestrictedScript("const f = function named(){ return 42; }; return f();")).toBe(false);
  });

  it("allows safe DOM/window read operations", () => {
    expect(isRestrictedScript("return document.title;")).toBe(false);
    expect(isRestrictedScript("return document.querySelector('h1').textContent;")).toBe(false);
    expect(
      isRestrictedScript("const elements = document.querySelectorAll('a'); return elements.length;"),
    ).toBe(false);
    expect(isRestrictedScript("return window.scrollX;")).toBe(false);
  });

  it("allows pure JS computation without dangerous API access", () => {
    expect(isRestrictedScript("return 1 + 2;")).toBe(false);
    expect(isRestrictedScript("const x = [1, 2, 3]; return x.map(n => n * 2);")).toBe(false);
    expect(isRestrictedScript("const obj = {a: 1, b: 2}; return JSON.stringify(obj);")).toBe(false);
  });

  it("returns warnings for each blocked pattern", () => {
    const warnings = getRestrictedScriptWarnings("document.cookie = 'x'; new Function('1+1')()");
    expect(warnings.length).toBeGreaterThanOrEqual(2);
    expect(warnings.some((w) => w.includes("document.cookie"))).toBe(true);
    expect(warnings.some((w) => /Function/.test(w))).toBe(true);
  });
});
