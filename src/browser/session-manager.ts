import fs from "node:fs/promises";
import path from "node:path";
import { Browser, BrowserContext, Page, chromium } from "playwright";
import { config, type BrowserMode } from "../config.js";
import type { NavigateOptions, NavigateResult, NetworkLog } from "../types.js";
import { createDomainSecurityConfig, isDomainAllowed } from "../utils/domain-security.js";
import { checkMemoryHealth } from "../utils/memory-monitor.js";

type DomainSecurityMode = "allowlist" | "denylist" | "off";

/**
 * Realistic User-Agent strings to avoid bot detection
 * Rotates between common desktop browsers
 */
const REALISTIC_USER_AGENTS = [
  "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36",
  "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/119.0.0.0 Safari/537.36",
  "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36",
  "Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36",
  "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.1 Safari/605.1.15",
];

/**
 * Headers to mimic a real browser and avoid bot detection
 */
const REALISTIC_HEADERS = {
  "Accept-Language": "en-US,en;q=0.9",
  "Accept": "text/html,application/xhtml+xml,application/xml;q=0.9,image/webp,*/*;q=0.8",
  "Accept-Encoding": "gzip, deflate, br",
  "DNT": "1",
  "Connection": "keep-alive",
  "Upgrade-Insecure-Requests": "1",
  "Cache-Control": "max-age=0",
};

interface SessionState {
  page: Page;
  mode: BrowserMode;
  profile: string;
}

export interface SessionPersistenceConfig {
  saveCookies?: boolean;
  saveLocalStorage?: boolean;
  saveSessionStorage?: boolean;
  cookiesPath?: string;
}

export class SessionManager {
  private persistentContexts = new Map<string, BrowserContext>();
  private incognitoBrowser: Browser | null = null;
  private incognitoContext: BrowserContext | null = null;
  private currentSession: SessionState | null = null;
  private domainSecurityMode: DomainSecurityMode = "off";
  private allowedDomains: Set<string> = new Set();
  private persistenceConfig: SessionPersistenceConfig = {
    saveCookies: true,
    saveLocalStorage: true,
    cookiesPath: path.join(config.browser.profileRoot, "cookies.json"),
  };
  private networkLogs: NetworkLog[] = [];
  private interceptedPages = new WeakSet<Page>();
  private userAgentIndex = 0;

  setDomainSecurityPolicy(mode: DomainSecurityMode, domains: string[] = []): void {
    this.domainSecurityMode = mode;
    this.allowedDomains = new Set(domains.map((d) => d.toLowerCase().trim()));
  }

  /**
   * Configure session persistence (cookies, local storage, etc.)
   */
  setPersistenceConfig(config: SessionPersistenceConfig): void {
    this.persistenceConfig = { ...this.persistenceConfig, ...config };
  }

  /**
   * Get next realistic User-Agent
   */
  private getNextUserAgent(): string {
    const agent = REALISTIC_USER_AGENTS[this.userAgentIndex % REALISTIC_USER_AGENTS.length];
    this.userAgentIndex += 1;
    return agent;
  }

  /**
   * Save cookies from a page context to disk for persistence
   */
  async saveCookies(profile: string): Promise<void> {
    if (!this.persistenceConfig.saveCookies) return;

    const context = this.persistentContexts.get(profile);
    if (!context) return;

    try {
      const cookies = await context.cookies();
      const cookiePath = this.persistenceConfig.cookiesPath || path.join(config.browser.profileRoot, `cookies-${profile}.json`);
      await fs.mkdir(path.dirname(cookiePath), { recursive: true });
      await fs.writeFile(cookiePath, JSON.stringify(cookies, null, 2));
      if (process.stdout.writable) {
        console.log(`💾 Saved ${cookies.length} cookies for profile '${profile}'`);
      }
    } catch (error: any) {
      const msg = error?.message || String(error);
      if (msg.includes("closed") || msg.includes("not supported") || msg.includes("Protocol error")) {
        if (process.stdout.writable) {
          console.log(`ℹ️ Browser closed before cookies could be saved for profile '${profile}'.`);
        }
      } else {
        if (process.stderr.writable) {
          console.warn(`⚠️ Failed to save cookies for profile '${profile}':`, error);
        }
      }
    }
  }

  /**
   * Load previously saved cookies into a context
   */
  async loadCookies(context: BrowserContext, profile: string): Promise<void> {
    if (!this.persistenceConfig.saveCookies) return;

    try {
      const cookiePath = this.persistenceConfig.cookiesPath || path.join(config.browser.profileRoot, `cookies-${profile}.json`);
      const cookieData = await fs.readFile(cookiePath, "utf-8");
      const cookies = JSON.parse(cookieData);
      await context.addCookies(cookies);
      console.log(`🍪 Loaded ${cookies.length} cookies for profile '${profile}'`);
    } catch {
      // Silently continue if no saved cookies exist
    }
  }

  async navigate(options: NavigateOptions): Promise<NavigateResult> {
    this.networkLogs = []; // Clear log buffer on new navigation
    const alert = checkMemoryHealth();
    if (alert?.level === "critical") {
      throw new Error(
        `Critical memory pressure (${alert.stats.heapUsed}MB / ${alert.stats.heapTotal}MB). Close contexts to free memory.`,
      );
    }

    const mode = options.mode ?? "persistent";
    const profile = options.profile?.trim() || "default";
    const timeoutMs = options.timeoutMs ?? config.browser.defaultNavigationTimeoutMs;
    const waitFor = options.waitFor ?? "domcontentloaded";

    const securityConfig = createDomainSecurityConfig(this.domainSecurityMode, Array.from(this.allowedDomains));
    if (!isDomainAllowed(options.url, securityConfig)) {
      throw new Error(
        `Domain blocked by security policy (${this.domainSecurityMode}). URL: ${options.url}`,
      );
    }

    const page = await this.ensurePage(mode, profile);
    const startedAt = Date.now();
    let response;
    try {
      response = await page.goto(options.url, {
        timeout: timeoutMs,
        waitUntil: waitFor,
      });
    } catch (error: any) {
      const msg = error?.message || String(error);
      if (msg.includes("timeout") || msg.includes("Timeout")) {
        console.log(`ℹ️ Navigation timed out after ${timeoutMs}ms waiting for '${waitFor}', but continuing as page is active.`);
      } else {
        throw error;
      }
    }

    const result: NavigateResult = {
      mode,
      profile,
      finalUrl: page.url(),
      statusCode: response?.status() ?? 0,
      loadTimeMs: Date.now() - startedAt,
    };

    this.currentSession = { page, mode, profile };
    return result;
  }

  getNetworkLogs(): NetworkLog[] {
    return this.networkLogs;
  }

  getActivePage(): Page {
    if (!this.currentSession) {
      throw new Error("No active page. Call browser_navigate first.");
    }

    return this.currentSession.page;
  }

  getCurrentSession() {
    return this.currentSession;
  }

  async close(): Promise<void> {
    // Save cookies from persistent contexts before closing
    for (const [profile, context] of this.persistentContexts.entries()) {
      try {
        await this.saveCookies(profile);
      } catch (error: any) {
        const msg = error?.message || String(error);
        if (!msg.includes("closed") && !msg.includes("not supported")) {
          console.warn(`Failed to save cookies for profile '${profile}':`, error);
        }
      }

      try {
        await context.close();
      } catch (error: any) {
        const msg = error?.message || String(error);
        if (!msg.includes("closed") && !msg.includes("not supported")) {
          console.warn(`Failed to close context for profile '${profile}':`, error);
        }
      }
    }

    if (this.incognitoContext) {
      await this.incognitoContext.close();
      this.incognitoContext = null;
    }

    if (this.incognitoBrowser) {
      await this.incognitoBrowser.close();
      this.incognitoBrowser = null;
    }

    this.persistentContexts.clear();
    this.currentSession = null;
  }

  private setupNetworkInterception(page: Page): void {
    if (this.interceptedPages.has(page)) return;
    this.interceptedPages.add(page);

    page.on("response", (response) => {
      try {
        const request = response.request();
        const type = request.resourceType();
        const contentType = response.headers()["content-type"] || "unknown";

        const log: NetworkLog = {
          url: response.url(),
          method: request.method(),
          resourceType: type,
          status: response.status(),
          contentType,
          timestamp: Date.now(),
        };

        this.networkLogs.push(log);

        if (this.networkLogs.length > 200) {
          this.networkLogs.shift();
        }
      } catch {
        // Ignore errors if response context is disposed
      }
    });
  }

  private async ensurePage(mode: BrowserMode, profile: string): Promise<Page> {
    let page: Page;
    if (mode === "incognito") {
      await this.resetIncognitoContext();
      const context = this.incognitoContext;

      if (!context) {
        throw new Error("Incognito context failed to initialize.");
      }

      page = await context.newPage();
    } else {
      const context = await this.ensurePersistentContext(profile);
      const pages = context.pages();
      if (pages.length > 0) {
        page = pages[0];
      } else {
        page = await context.newPage();
      }
    }

    this.setupNetworkInterception(page);
    return page;
  }

  private touchProfile(profile: string, context: BrowserContext): void {
    this.persistentContexts.delete(profile);
    this.persistentContexts.set(profile, context);
  }

  private async ensurePersistentContext(profile: string): Promise<BrowserContext> {
    const existing = this.persistentContexts.get(profile);
    if (existing) {
      this.touchProfile(profile, existing);
      return existing;
    }

    const alert = checkMemoryHealth();
    if (alert && this.persistentContexts.size > 0) {
      // Gracefully close oldest inactive session context
      const oldestProfile = this.persistentContexts.keys().next().value;
      if (oldestProfile && oldestProfile !== profile) {
        console.log(`🧹 Memory pressure warning: Closing oldest idle profile '${oldestProfile}'`);
        const oldestContext = this.persistentContexts.get(oldestProfile);
        if (oldestContext) {
          try {
            await this.saveCookies(oldestProfile);
            await oldestContext.close();
          } catch (e) {
            console.warn(`Failed to close oldest idle profile context: ${e}`);
          }
          this.persistentContexts.delete(oldestProfile);
        }
      }
    }

    const profileDir = path.join(config.browser.profileRoot, profile);
    await fs.mkdir(profileDir, { recursive: true });

    const context = await chromium.launchPersistentContext(profileDir, {
      headless: config.browser.headless,
      userAgent: this.getNextUserAgent(),
      args: [
        "--disable-dev-shm-usage",
        // Additional anti-detection flags
        "--disable-blink-features=AutomationControlled",
        "--no-default-browser-check",
      ],
      // Set default headers for all requests
      extraHTTPHeaders: REALISTIC_HEADERS,
      // Better viewport to mimic real browser
      viewport: { width: 1920, height: 1080 },
      // Timezone and locale settings
      locale: "en-US",
      timezoneId: "America/New_York",
      geolocation: { latitude: 40.7128, longitude: -74.006 }, // New York
      permissions: ["geolocation"],
    });

    // Load previously saved cookies if they exist
    await this.loadCookies(context, profile);

    this.touchProfile(profile, context);
    return context;
  }

  private async resetIncognitoContext(): Promise<void> {
    if (!this.incognitoBrowser) {
      this.incognitoBrowser = await chromium.launch({
        headless: config.browser.headless,
        args: ["--disable-dev-shm-usage"],
      });
    }

    if (this.incognitoContext) {
      await this.incognitoContext.close();
    }

    this.incognitoContext = await this.incognitoBrowser.newContext();
  }
}
