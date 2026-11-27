import { execFile } from 'node:child_process';
import fs from 'node:fs/promises';
import { promisify } from 'node:util';
import {
  chromium,
  type Browser,
  type BrowserContext,
  type Page,
  type Route,
} from 'playwright';
import { CHROME_PROFILE_DIR, getCdpCandidates } from '../config.js';
import { CuaError } from '../errors.js';
import {
  checkBlockedNavigationReason,
  getBlockedRouteRegex,
  isBlockedNetworkError,
  validateCdpEndpoint,
  validateNavigationUrl,
} from '../security/auth.js';
import { hudHideTransient, hudSetIdle, type CursorPoint } from './hud.js';
import { invalidateSnapshotRefs } from './perception.js';

const execFileAsync = promisify(execFile);

export type ConnectionMode = 'attached-cdp' | 'managed-profile' | 'disconnected';

export interface TabSummary {
  index: number;
  title: string;
  url: string;
  active: boolean;
}

export interface ConnectionStatus {
  mode: ConnectionMode;
  endpoint?: string;
  diagnostic?: string;
  tabs: TabSummary[];
}

function isUsablePageUrl(url: string): boolean {
  return (
    url.startsWith('http://') ||
    url.startsWith('https://') ||
    url === 'about:blank'
  );
}

/** Return true when a tab URL represents an unused blank/new-tab page. */
export function isBlankTabUrl(url: string): boolean {
  const normalized = url.trim().toLowerCase();
  return (
    normalized === '' ||
    normalized === 'about:blank' ||
    normalized === 'chrome://newtab' ||
    normalized === 'chrome://newtab/' ||
    normalized === 'edge://newtab' ||
    normalized === 'edge://newtab/'
  );
}

/** Return true when a tab URL represents a browser network/load error page. */
export function isErrorTabUrl(url: string): boolean {
  const normalized = url.trim().toLowerCase();
  return (
    normalized.startsWith('chrome-error://') ||
    normalized.startsWith('edge-error://')
  );
}

/** Return true when a tab URL is safe to reuse (unused blank tab or failed error page). */
export function isReusableTabUrl(url: string): boolean {
  return isBlankTabUrl(url) || isErrorTabUrl(url);
}

/** Return true when two http(s) URLs share the exact same origin (protocol + host + port). */
export function sameOriginUrls(tabUrl: string, targetUrl: string): boolean {
  try {
    const a = new URL(tabUrl);
    const b = new URL(targetUrl);
    if (
      (a.protocol !== 'http:' && a.protocol !== 'https:') ||
      (b.protocol !== 'http:' && b.protocol !== 'https:')
    ) {
      return false;
    }
    return a.origin === b.origin && a.origin !== 'null';
  } catch {
    return false;
  }
}

/** Verify that a page's landed URL (after redirects or clicks) satisfies navigation safety rules. */
export async function assertSafeLandedPage(page: Page): Promise<void> {
  const landed = page.url();
  if (!landed || isBlankTabUrl(landed)) return;
  try {
    validateNavigationUrl(landed);
  } catch (err) {
    await page.goto('about:blank').catch(() => {});
    if (err instanceof CuaError && err.code === 'SafetyBlocked') {
      throw err;
    }
    throw new CuaError(
      'SafetyBlocked',
      `Navigation landed on blocked URI "${landed}"`,
      { url: landed },
    );
  }
}

/**
 * Compare an open tab URL against a target navigation URL.
 * Matches origin, normalized pathname (trailing slash ignored), search query,
 * and hash when the target URL specifies one.
 */
export function urlsMatchForTabLookup(tabUrl: string, targetUrl: string): boolean {
  if (tabUrl === targetUrl) return true;
  try {
    const a = new URL(tabUrl);
    const b = new URL(targetUrl);
    if (a.origin !== b.origin) return false;
    const normPath = (p: string) => (p.length > 1 ? p.replace(/\/+$/, '') : p);
    if (normPath(a.pathname) !== normPath(b.pathname)) return false;
    if (a.search !== b.search) return false;
    if (b.hash && a.hash !== b.hash) return false;
    return true;
  } catch {
    return false;
  }
}

async function isChromeProcessRunning(): Promise<boolean> {
  try {
    if (process.platform === 'win32') {
      const { stdout } = await execFileAsync(
        'tasklist',
        ['/FI', 'IMAGENAME eq chrome.exe', '/NH'],
        { timeout: 1500 },
      );
      return /chrome\.exe/i.test(stdout);
    }
    if (process.platform === 'darwin') {
      await execFileAsync('pgrep', ['-x', 'Google Chrome'], { timeout: 1500 });
      return true;
    }
    if (process.platform === 'linux') {
      try {
        await execFileAsync('pgrep', ['-x', 'chrome'], { timeout: 1500 });
        return true;
      } catch {
        await execFileAsync('pgrep', ['-x', 'chromium'], { timeout: 1500 });
        return true;
      }
    }
    return false;
  } catch {
    return false;
  }
}

async function probeCdpHttp(cdpUrl: string): Promise<boolean> {
  try {
    const res = await fetch(`${cdpUrl}/json/version`, {
      signal: AbortSignal.timeout(800),
    });
    return res.ok;
  } catch {
    return false;
  }
}

const TAB_OWNED_STORAGE_KEY = '__agy_cua_owned__';
const TAB_PROBE_TIMEOUT_MS = 300;

export class BrowserManager {
  private browser: Browser | null = null;
  private context: BrowserContext | null = null;
  private activePage: Page | null = null;
  private mode: ConnectionMode = 'disconnected';
  private cdpChannelKind: 'channel' | 'explicit-url' | null = null;
  private endpoint: string | undefined;
  private diagnostic: string | undefined;
  private contextClosed = false;
  private lastCursorPos: CursorPoint | null = null;
  private hudActive = false;
  private trackedPages = new WeakSet<Page>();
  private trackedContexts = new WeakSet<BrowserContext>();
  private ownedPages = new WeakSet<Page>();
  private failedNavPages = new WeakSet<Page>();
  private dialogEvents: string[] = [];
  private routeCleanups: Array<() => Promise<void>> = [];
  private routeSetupPromises: Promise<void>[] = [];
  private blockedNavReason = new WeakMap<Page, string>();

  private isConnected(): boolean {
    if (this.mode === 'attached-cdp') {
      return Boolean(this.browser?.isConnected() && this.context && !this.contextClosed);
    }
    if (this.mode === 'managed-profile') {
      if (!this.context || this.contextClosed) return false;
      if (this.browser && !this.browser.isConnected()) return false;
      try {
        this.context.pages();
        return true;
      } catch {
        return false;
      }
    }
    return false;
  }

  private pickBestPage(context?: BrowserContext): Page | null {
    const pages = context
      ? context.pages().filter((p) => !p.isClosed())
      : this.getOpenPages();
    if (pages.length === 0) return null;
    for (let i = pages.length - 1; i >= 0; i--) {
      if (isUsablePageUrl(pages[i].url())) {
        return pages[i];
      }
    }
    return pages[pages.length - 1];
  }

  private async probePageVisibility(
    page: Page,
  ): Promise<{ visible: boolean; focused: boolean }> {
    if (page.isClosed()) return { visible: false, focused: false };
    const url = page.url();
    if (
      url.startsWith('chrome://') ||
      url.startsWith('edge://') ||
      url.startsWith('devtools://')
    ) {
      return { visible: false, focused: false };
    }
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      const evalPromise = page
        .evaluate(() => ({
          visible: document.visibilityState === 'visible',
          focused: typeof document.hasFocus === 'function' ? document.hasFocus() : false,
        }))
        .catch(() => ({ visible: false, focused: false }));
      const timeoutPromise = new Promise<{ visible: boolean; focused: boolean }>((resolve) => {
        timer = setTimeout(
          () => resolve({ visible: false, focused: false }),
          TAB_PROBE_TIMEOUT_MS,
        );
      });
      return await Promise.race([evalPromise, timeoutPromise]);
    } finally {
      if (timer) clearTimeout(timer);
    }
  }

  private async detectForegroundPage(pages: Page[]): Promise<Page | null> {
    if (pages.length === 0) return null;
    if (pages.length === 1) return pages[0];
    const states = await Promise.all(pages.map((p) => this.probePageVisibility(p)));
    const focusedPages = pages.filter((_, idx) => states[idx].focused && states[idx].visible);
    if (focusedPages.length === 1) return focusedPages[0];
    if (focusedPages.length > 1) {
      if (this.activePage && focusedPages.includes(this.activePage)) {
        return this.activePage;
      }
      return focusedPages[focusedPages.length - 1];
    }
    const visiblePages = pages.filter((_, idx) => states[idx].visible);
    if (visiblePages.length === 1) return visiblePages[0];
    if (visiblePages.length > 1) {
      if (this.activePage && visiblePages.includes(this.activePage)) {
        return this.activePage;
      }
      return visiblePages[visiblePages.length - 1];
    }
    return null;
  }

  private async pickBestPageAsync(context?: BrowserContext): Promise<Page | null> {
    const pages = context
      ? context.pages().filter((p) => !p.isClosed())
      : this.getOpenPages();
    if (pages.length === 0) return null;
    const fg = await this.detectForegroundPage(pages);
    if (fg && (isUsablePageUrl(fg.url()) || isReusableTabUrl(fg.url()))) {
      return fg;
    }
    return this.pickBestPage(context);
  }

  markTabOwned(page: Page): void {
    this.ownedPages.add(page);
  }

  isOwnedPageInMemory(page: Page): boolean {
    return this.ownedPages.has(page);
  }

  markNavigationFailed(page: Page): void {
    this.failedNavPages.add(page);
  }

  clearNavigationFailed(page: Page): void {
    this.failedNavPages.delete(page);
  }

  async persistTabOwnership(page: Page): Promise<void> {
    if (page.isClosed()) return;
    this.ownedPages.add(page);
    const url = page.url();
    if (!url.startsWith('http://') && !url.startsWith('https://')) return;
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      const evalPromise = page
        .evaluate((key) => {
          try {
            window.sessionStorage?.setItem(key, '1');
          } catch {
            // Ignore opaque origins or disabled storage.
          }
        }, TAB_OWNED_STORAGE_KEY)
        .catch(() => {});
      const timeoutPromise = new Promise<void>((resolve) => {
        timer = setTimeout(resolve, TAB_PROBE_TIMEOUT_MS);
      });
      await Promise.race([evalPromise, timeoutPromise]);
    } finally {
      if (timer) clearTimeout(timer);
    }
  }

  private async isOwnedTab(page: Page): Promise<boolean> {
    if (page.isClosed()) return false;
    if (this.ownedPages.has(page)) return true;
    const url = page.url();
    if (!url.startsWith('http://') && !url.startsWith('https://')) return false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      const evalPromise = page
        .evaluate((key) => {
          try {
            return window.sessionStorage?.getItem(key) === '1';
          } catch {
            return false;
          }
        }, TAB_OWNED_STORAGE_KEY)
        .catch(() => false);
      const timeoutPromise = new Promise<boolean>((resolve) => {
        timer = setTimeout(() => resolve(false), TAB_PROBE_TIMEOUT_MS);
      });
      const owned = await Promise.race([evalPromise, timeoutPromise]);
      if (owned) {
        this.ownedPages.add(page);
      }
      return owned;
    } finally {
      if (timer) clearTimeout(timer);
    }
  }

  private attachPageListeners(page: Page): void {
    if (this.trackedPages.has(page)) return;
    this.trackedPages.add(page);

    page.on('dialog', async (dialog) => {
      const entry = `[dialog:${dialog.type()}] ${dialog.message()} (auto-dismissed)`;
      if (this.dialogEvents.length < 50) {
        this.dialogEvents.push(entry);
      }
      await dialog.dismiss().catch(() => {});
    });

    page.on('popup', (popup) => {
      this.attachPageListeners(popup);
      this.activePage = popup;
      if (this.hudActive) {
        void hudSetIdle(popup, this.lastCursorPos, 'Active');
      }
    });

    page.on('domcontentloaded', () => {
      if (this.hudActive && !page.isClosed() && page === this.activePage) {
        void hudSetIdle(page, this.lastCursorPos, 'Active');
      }
    });

    page.on('request', (req) => {
      if (req.isNavigationRequest() && req.frame() === page.mainFrame()) {
        const reason = checkBlockedNavigationReason(req.url());
        if (reason) {
          this.blockedNavReason.set(page, reason);
        }
      }
    });

    page.on('response', (res) => {
      if (res.status() >= 300 && res.status() < 400 && res.frame() === page.mainFrame()) {
        const loc = res.headers()['location'];
        if (loc) {
          try {
            const resolved = new URL(loc, res.url()).toString();
            const reason = checkBlockedNavigationReason(resolved);
            if (reason) {
              this.blockedNavReason.set(page, reason);
            }
          } catch {
            // Ignore malformed location header.
          }
        }
      }
    });
  }

  consumeBlockedNavigation(page: Page): string | null {
    const reason = this.blockedNavReason.get(page) ?? null;
    this.blockedNavReason.delete(page);
    return reason;
  }

  private attachContextListeners(context: BrowserContext): void {
    if (this.trackedContexts.has(context)) return;
    this.trackedContexts.add(context);

    const routeRegex = getBlockedRouteRegex();
    const routeHandler = (route: Route) => route.abort('blockedbyclient').catch(() => {});
    const setup = context
      .route(routeRegex, routeHandler)
      .then(() => {
        this.routeCleanups.push(() => context.unroute(routeRegex, routeHandler).catch(() => {}));
      })
      .catch(() => {});
    this.routeSetupPromises.push(setup);

    context.on('close', () => {
      if (this.context === context) {
        this.contextClosed = true;
        this.resetState();
      }
    });

    context.on('page', (page) => {
      this.attachPageListeners(page);
    });

    for (const p of context.pages()) {
      this.attachPageListeners(p);
    }
  }

  private async ensureRoutesReady(): Promise<void> {
    if (this.routeSetupPromises.length === 0) return;
    const pending = this.routeSetupPromises.splice(0, this.routeSetupPromises.length);
    await Promise.allSettled(pending);
  }

  private attachLifecycleListeners(context: BrowserContext, browser?: Browser): void {
    this.contextClosed = false;
    this.attachContextListeners(context);
    for (const ctx of browser?.contexts() ?? []) {
      this.attachContextListeners(ctx);
    }
    browser?.on('disconnected', () => {
      if (this.browser === browser) {
        this.resetState();
      }
    });
  }

  private resetState(): void {
    this.browser = null;
    this.context = null;
    this.activePage = null;
    this.mode = 'disconnected';
    this.cdpChannelKind = null;
    this.endpoint = undefined;
    this.diagnostic = undefined;
    this.contextClosed = false;
    this.lastCursorPos = null;
    this.hudActive = false;
    this.trackedPages = new WeakSet<Page>();
    this.trackedContexts = new WeakSet<BrowserContext>();
    this.ownedPages = new WeakSet<Page>();
    this.failedNavPages = new WeakSet<Page>();
    this.dialogEvents = [];
    this.routeCleanups = [];
    this.routeSetupPromises = [];
    this.blockedNavReason = new WeakMap<Page, string>();
  }

  private getOpenPages(): Page[] {
    const contexts = this.browser?.contexts() ?? (this.context ? [this.context] : []);
    const seen = new Set<Page>();
    const pages: Page[] = [];
    for (const ctx of contexts) {
      this.attachContextListeners(ctx);
      for (const p of ctx.pages()) {
        if (!p.isClosed() && !seen.has(p)) {
          this.attachPageListeners(p);
          seen.add(p);
          pages.push(p);
        }
      }
    }
    return pages;
  }

  drainDialogEvents(): string[] {
    if (this.dialogEvents.length === 0) return [];
    return this.dialogEvents.splice(0, this.dialogEvents.length);
  }

  private async connectAndBindCdp(
    endpointOrChannel: string,
    timeoutMs: number,
    displayEndpoint: string,
  ): Promise<Page> {
    const browser = await chromium.connectOverCDP(endpointOrChannel, {
      timeout: timeoutMs,
    });
    const context = browser.contexts()[0] ?? (await browser.newContext());
    this.browser = browser;
    this.context = context;
    this.mode = 'attached-cdp';
    this.cdpChannelKind = endpointOrChannel === 'chrome' ? 'channel' : 'explicit-url';
    this.endpoint = displayEndpoint;
    this.diagnostic = undefined;
    this.attachLifecycleListeners(context, browser);
    await this.ensureRoutesReady();
    const best = await this.pickBestPageAsync();
    if (best) {
      this.activePage = best;
    } else {
      this.activePage = await context.newPage();
      this.markTabOwned(this.activePage);
    }
    this.attachPageListeners(this.activePage);
    await this.activePage.bringToFront().catch(() => {});
    return this.activePage;
  }

  async attachCdp(targetEndpoint?: string): Promise<Page> {
    const validatedTarget =
      targetEndpoint !== undefined ? validateCdpEndpoint(targetEndpoint) : undefined;

    if (validatedTarget) {
      await this.disconnect();
    }

    if (validatedTarget === 'chrome') {
      try {
        return await this.connectAndBindCdp(
          'chrome',
          10000,
          'chrome (default remote debugging)',
        );
      } catch (err) {
        throw new CuaError(
          'BrowserUnavailable',
          `Could not attach to open Chrome via remote debugging channel: ${err instanceof Error ? err.message : String(err)}`,
        );
      }
    }

    const candidates = validatedTarget ? [validatedTarget] : getCdpCandidates();
    for (const url of candidates) {
      const reachable = url.startsWith('ws') ? true : await probeCdpHttp(url);
      if (!reachable) continue;
      return await this.connectAndBindCdp(url, 5000, url);
    }

    if (!validatedTarget) {
      try {
        // Chrome 136+ remote debugging (chrome://inspect/#remote-debugging) uses
        // DevToolsActivePort without /json/version and may need >2s for handshake/approval.
        return await this.connectAndBindCdp(
          'chrome',
          10000,
          'chrome (default remote debugging)',
        );
      } catch {
        // Channel remote debugging not enabled; fall through.
      }
    }

    throw new CuaError(
      'BrowserUnavailable',
      `Could not attach to an open Chrome instance via CDP (${candidates.join(', ')}).`,
    );
  }

  /** Ensure a Chrome context is connected (attached-cdp preferred, else managed-profile). */
  async ensureConnected(): Promise<BrowserContext> {
    if (this.isConnected() && this.context) {
      await this.ensureRoutesReady();
      return this.context;
    }

    try {
      await this.attachCdp();
      if (this.context) return this.context;
    } catch {
      // Fall back to a visible managed persistent Chrome window.
    }

    const runningNoCdp = await isChromeProcessRunning();
    await fs.mkdir(CHROME_PROFILE_DIR, { recursive: true });

    let context: BrowserContext;
    try {
      context = await chromium.launchPersistentContext(CHROME_PROFILE_DIR, {
        channel: 'chrome',
        headless: false,
        viewport: null,
        ignoreDefaultArgs: ['--enable-automation'],
        args: ['--no-first-run', '--no-default-browser-check'],
      });
    } catch (err) {
      throw new CuaError(
        'BrowserUnavailable',
        `Failed to launch managed Chrome window (verify Google Chrome is installed and no leftover Chrome process is locking ${CHROME_PROFILE_DIR}): ${err instanceof Error ? err.message : String(err)}`,
      );
    }

    this.browser = context.browser();
    this.context = context;
    this.mode = 'managed-profile';
    this.endpoint = CHROME_PROFILE_DIR;
    this.diagnostic = runningNoCdp
      ? 'Open Chrome did not expose remote debugging (port 9222 or chrome://inspect/#remote-debugging); launched persistent managed Chrome window instead.'
      : 'No open Chrome detected; launched persistent managed Chrome window.';
    this.attachLifecycleListeners(context, this.browser ?? undefined);
    await this.ensureRoutesReady();

    const best = await this.pickBestPageAsync(context);
    if (best) {
      this.activePage = best;
    } else {
      this.activePage = await context.newPage();
      this.markTabOwned(this.activePage);
    }
    this.attachPageListeners(this.activePage);
    await this.activePage.bringToFront().catch(() => {});
    return context;
  }

  async ensurePage(): Promise<Page> {
    const context = await this.ensureConnected();
    if (this.activePage && !this.activePage.isClosed()) {
      this.attachPageListeners(this.activePage);
      await this.ensureRoutesReady();
      return this.activePage;
    }
    const best = await this.pickBestPageAsync();
    if (best) {
      this.activePage = best;
    } else {
      this.activePage = await context.newPage();
      this.markTabOwned(this.activePage);
    }
    this.attachPageListeners(this.activePage);
    await this.ensureRoutesReady();
    return this.activePage;
  }

  /** Find an existing open tab matching the given URL in the connected window. */
  async findTabByUrl(targetUrl: string): Promise<Page | null> {
    const pages = this.getOpenPages();
    if (
      this.activePage &&
      !this.activePage.isClosed() &&
      !this.failedNavPages.has(this.activePage) &&
      urlsMatchForTabLookup(this.activePage.url(), targetUrl)
    ) {
      return this.activePage;
    }
    for (const p of pages) {
      if (this.failedNavPages.has(p)) continue;
      if (urlsMatchForTabLookup(p.url(), targetUrl)) {
        return p;
      }
    }
    return null;
  }

  /**
   * Locate and reuse tabs conservatively (Option A+):
   * 1. Switch to a tab already displaying targetUrl (exact match).
   * 2. Navigate in place if the current foreground/active tab shares the same origin.
   * 3. Reuse the current foreground/active tab if it is blank or a failed error page.
   * 4. Reuse a plugin-owned background tab sharing the same origin (never overwriting user's manual background tabs).
   * 5. Reuse any other unused blank or failed error tab in the window.
   * 6. Otherwise open a single new plugin-owned tab.
   */
  async openOrSwitchUrl(
    targetUrl: string,
    opts?: { currentTab?: boolean; newTab?: boolean },
  ): Promise<{
    page: Page;
    action: 'switched' | 'reused-same-origin' | 'reused-blank' | 'new-tab' | 'current-tab';
  }> {
    const context = await this.ensureConnected();
    await this.ensureRoutesReady();

    if (opts?.newTab) {
      const page = await context.newPage();
      this.activePage = page;
      this.markTabOwned(page);
      this.attachPageListeners(page);
      await page.bringToFront().catch(() => {});
      return { page, action: 'new-tab' };
    }

    if (opts?.currentTab) {
      const page = await this.ensurePage();
      await page.bringToFront().catch(() => {});
      return { page, action: 'current-tab' };
    }

    const pages = this.getOpenPages();

    // 1. Exact URL match across open tabs -> switch directly.
    const existing = await this.findTabByUrl(targetUrl);
    if (existing) {
      this.activePage = existing;
      this.attachPageListeners(existing);
      await existing.bringToFront().catch(() => {});
      return { page: existing, action: 'switched' };
    }

    // Detect the true foreground tab in Chrome (respecting manual tab switches).
    const detectedForeground = await this.detectForegroundPage(pages);
    const currentTab =
      detectedForeground ??
      (this.activePage && !this.activePage.isClosed() ? this.activePage : null);

    // 2. Current foreground/active tab shares the same origin -> navigate in place.
    if (currentTab && !currentTab.isClosed() && sameOriginUrls(currentTab.url(), targetUrl)) {
      this.activePage = currentTab;
      this.attachPageListeners(currentTab);
      await currentTab.bringToFront().catch(() => {});
      return { page: currentTab, action: 'reused-same-origin' };
    }

    // 3. Current foreground/active tab is blank or an error page -> reuse it.
    if (currentTab && !currentTab.isClosed() && isReusableTabUrl(currentTab.url())) {
      this.activePage = currentTab;
      this.markTabOwned(currentTab);
      this.attachPageListeners(currentTab);
      await currentTab.bringToFront().catch(() => {});
      return { page: currentTab, action: 'reused-blank' };
    }

    // 4. Plugin-owned background tab shares the same origin -> reuse without overwriting user's manual tabs.
    for (let i = pages.length - 1; i >= 0; i--) {
      const p = pages[i];
      if (p === currentTab || p.isClosed()) continue;
      if (sameOriginUrls(p.url(), targetUrl) && (await this.isOwnedTab(p))) {
        this.activePage = p;
        this.attachPageListeners(p);
        await p.bringToFront().catch(() => {});
        return { page: p, action: 'reused-same-origin' };
      }
    }

    // 5. Any other unused blank or failed error tab in the window -> reuse it.
    for (let i = pages.length - 1; i >= 0; i--) {
      const p = pages[i];
      if (p === currentTab || p.isClosed()) continue;
      if (isReusableTabUrl(p.url())) {
        this.activePage = p;
        this.markTabOwned(p);
        this.attachPageListeners(p);
        await p.bringToFront().catch(() => {});
        return { page: p, action: 'reused-blank' };
      }
    }

    // 6. Fallback: open a single new plugin-owned tab.
    const page = await context.newPage();
    this.activePage = page;
    this.markTabOwned(page);
    this.attachPageListeners(page);
    await page.bringToFront().catch(() => {});
    return { page, action: 'new-tab' };
  }

  async listTabs(): Promise<TabSummary[]> {
    if (!this.isConnected()) {
      return [];
    }
    const pages = this.getOpenPages();
    const tabs: TabSummary[] = [];
    for (let i = 0; i < pages.length; i++) {
      const p = pages[i];
      let title = '';
      try {
        title = await p.title();
      } catch {
        title = '';
      }
      tabs.push({
        index: i,
        title,
        url: p.url(),
        active: p === this.activePage,
      });
    }
    return tabs;
  }

  async assertSafePage(page: Page): Promise<void> {
    const blocked = this.consumeBlockedNavigation(page);
    if (blocked) {
      await page.goto('about:blank').catch(() => {});
      throw new CuaError('SafetyBlocked', blocked);
    }
    await assertSafeLandedPage(page);
  }

  async newTab(url?: string, timeoutMs = 25000): Promise<Page> {
    await this.ensurePage();
    if (!this.context) {
      throw new CuaError('BrowserUnavailable', 'Browser context unavailable.');
    }
    const page = await this.context.newPage();
    this.activePage = page;
    this.markTabOwned(page);
    this.attachPageListeners(page);
    if (url) {
      const safe = validateNavigationUrl(url);
      try {
        await page.goto(safe, { waitUntil: 'domcontentloaded', timeout: timeoutMs });
      } catch (err) {
        this.markNavigationFailed(page);
        const blocked = this.consumeBlockedNavigation(page);
        if (blocked || isBlockedNetworkError(err)) {
          await page.goto('about:blank').catch(() => {});
          throw new CuaError(
            'SafetyBlocked',
            blocked || `Blocked redirect or unsafe navigation from ${safe}`,
            { url: safe },
          );
        }
        throw new CuaError(
          'NavigationFailed',
          `Failed to navigate new tab to ${safe}: ${err instanceof Error ? err.message : String(err)}`,
        );
      }
      this.clearNavigationFailed(page);
      await this.assertSafePage(page);
      await this.persistTabOwnership(page);
    }
    await page.bringToFront().catch(() => {});
    return page;
  }

  async switchTab(matcher: number | string): Promise<Page> {
    await this.ensurePage();
    const pages = this.getOpenPages();
    if (pages.length === 0) {
      throw new CuaError('BrowserUnavailable', 'No open browser tabs available.');
    }
    let target: Page | undefined;

    if (typeof matcher === 'number') {
      target = pages[matcher];
    } else {
      const needle = matcher.toLowerCase();
      for (const p of pages) {
        const title = (await p.title().catch(() => '')).toLowerCase();
        if (p.url().toLowerCase().includes(needle) || title.includes(needle)) {
          target = p;
          break;
        }
      }
    }

    if (!target) {
      throw new CuaError(
        'InvalidArgument',
        `Tab matching ${JSON.stringify(matcher)} was not found.`,
      );
    }

    this.activePage = target;
    this.attachPageListeners(target);
    await target.bringToFront().catch(() => {});
    return target;
  }

  async closeTab(index?: number): Promise<void> {
    if (!this.isConnected()) return;
    const pages = this.getOpenPages();
    const target =
      typeof index === 'number' ? pages[index] : (this.activePage ?? pages[0]);
    if (!target) return;
    await target.close().catch(() => {});
    if (this.activePage === target) {
      this.activePage = this.pickBestPage();
    }
  }

  getActivePage(): Page | null {
    return this.activePage && !this.activePage.isClosed() ? this.activePage : null;
  }

  getCursorPos(): CursorPoint | null {
    return this.lastCursorPos;
  }

  setCursorPos(x: number, y: number): void {
    if (Number.isFinite(x) && Number.isFinite(y)) {
      this.lastCursorPos = { x: Math.round(x), y: Math.round(y) };
    }
  }

  setHudActive(active: boolean): void {
    this.hudActive = active;
  }

  /** Keep the HUD cursor visible while an active browser task pauses between tool calls. */
  async setActiveHudIdle(text = 'Active'): Promise<void> {
    if (!this.isConnected()) return;
    this.hudActive = true;
    const page = this.getActivePage();
    if (!page || page.isClosed()) return;
    await hudSetIdle(page, this.lastCursorPos, text);
  }

  /** Hide visual HUD overlays on all currently open pages. */
  async hideAllHuds(): Promise<void> {
    const pages = this.getOpenPages();
    if (pages.length === 0) return;
    await Promise.allSettled(pages.map((p) => hudHideTransient(p)));
  }

  /** Clear cached element refs on all open pages and invalidate snapshot generation. */
  async clearRefs(): Promise<void> {
    invalidateSnapshotRefs();
    const pages = this.getOpenPages();
    if (pages.length === 0) return;
    await Promise.allSettled(
      pages.map((p) =>
        p
          .evaluate(() => {
            const win = window as unknown as Record<string, unknown>;
            delete win.__agyCuaRefs;
            delete win.__agyCuaSnapshotId;
          })
          .catch(() => {}),
      ),
    );
  }

  /**
   * Release visual control indicators cleanly for human handoff or turn completion.
   * For explicit CDP URLs, disconnect the CDP client so automation state resets;
   * for Chrome's built-in remote-debugging channel, keep the authorized socket alive
   * across turns (while hiding HUDs) so Chrome does not re-prompt for permission.
   */
  async releaseControl(): Promise<{ released: boolean; mode: ConnectionMode }> {
    const previousMode = this.mode;
    this.hudActive = false;
    this.lastCursorPos = null;
    await this.hideAllHuds();
    if (this.mode === 'attached-cdp') {
      if (this.cdpChannelKind === 'explicit-url') {
        await this.disconnect({ preserveRefs: true });
      }
      return { released: true, mode: previousMode };
    }
    return { released: false, mode: previousMode };
  }

  async getStatus(): Promise<ConnectionStatus> {
    const tabs = await this.listTabs();
    return {
      mode: this.isConnected() ? this.mode : 'disconnected',
      endpoint: this.endpoint,
      diagnostic: this.diagnostic,
      tabs,
    };
  }

  async disconnect(opts?: { preserveRefs?: boolean }): Promise<void> {
    const mode = this.mode;
    const browser = this.browser;
    const context = this.context;
    const routeCleanups = this.routeCleanups.splice(0, this.routeCleanups.length);
    try {
      if (this.isConnected()) {
        await Promise.allSettled(routeCleanups.map((fn) => fn()));
        await this.hideAllHuds();
        if (!opts?.preserveRefs) {
          await this.clearRefs();
        }
      } else if (!opts?.preserveRefs) {
        invalidateSnapshotRefs();
      }
      if (mode === 'attached-cdp') {
        await browser?.close().catch(() => {});
      } else if (mode === 'managed-profile') {
        await context?.close().catch(() => {});
      }
    } finally {
      this.resetState();
    }
  }
}
