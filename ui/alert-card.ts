/**
 * Renderer for the Datto RMM alert card (MCP Apps). Runs in the host's sandboxed iframe, receives
 * the datto_get_alert result, and calls datto_resolve_alert for the "Resolve alert" button.
 *
 * The server attaches the card data to the result's _meta (see src/alertCard.ts). Alert text and
 * hostnames are untrusted, so they only ever land in text nodes (no innerHTML).
 *
 * The card is neutral unless the server injects window.__BRAND__ (MCP_BRAND_* settings).
 */
import { App } from "@modelcontextprotocol/ext-apps";

interface Brand {
  name?: string;
  logoUrl?: string;
  primaryColor?: string;
  accentColor?: string;
  bg?: string;
  text?: string;
}
declare global {
  interface Window {
    __BRAND__?: Brand;
  }
}

/** Mirror of AlertCard in src/alertCard.ts — keep in sync. */
interface AlertCard {
  alertUid: string;
  title: string;
  message?: string;
  priority?: string;
  status?: string;
  device?: string;
  site?: string;
  category?: string;
  createdAt?: string;
  resolvedBy?: string;
  canResolve: boolean;
}

const brand: Brand = window.__BRAND__ ?? {};

// Apply any injected brand overrides onto the CSS custom properties.
function applyBrand(): void {
  const root = document.documentElement.style;
  if (brand.primaryColor) root.setProperty("--brand-primary", brand.primaryColor);
  if (brand.accentColor) root.setProperty("--brand-accent", brand.accentColor);
  if (brand.bg) root.setProperty("--brand-bg", brand.bg);
  if (brand.text) root.setProperty("--brand-text", brand.text);
}

const app = new App({ name: "Datto RMM Alert Card", version: "1.0.0" });
let current: AlertCard | null = null;

/** Create an element with a class and (safe, text-node) children. */
function el(
  tag: string,
  className = "",
  ...children: Array<Node | string | null>
): HTMLElement {
  const node = document.createElement(tag);
  if (className) node.className = className;
  for (const child of children) {
    if (child == null) continue;
    node.append(child); // strings become text nodes — never parsed as HTML
  }
  return node;
}

function fmtDate(iso: string): string {
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return iso;
  return d.toLocaleString(undefined, {
    month: "short",
    day: "numeric",
    hour: "numeric",
    minute: "2-digit",
  });
}

function field(label: string, value: string | undefined, withDot = false): HTMLElement | null {
  if (!value) return null;
  const valueEl = el("div", withDot ? "field__value sla" : "field__value");
  if (withDot) valueEl.append(el("span", "dot"));
  valueEl.append(value);
  return el("div", "field", el("div", "field__label", label), valueEl);
}

function badge(text: string | undefined, cls: string): HTMLElement | null {
  return text ? el("span", `badge ${cls}`, text) : null;
}

function render(a: AlertCard): void {
  current = a;

  // Brand identity only renders when a brand was injected — the neutral
  // default card carries no identity at all.
  const brandId = el("span", "brandid");
  if (brand.logoUrl) {
    const logo = document.createElement("img");
    logo.src = brand.logoUrl;
    logo.alt = brand.name ?? "";
    logo.style.display = "inline-block";
    brandId.append(logo);
  }
  if (brand.name) brandId.append(el("span", "brand", brand.name));

  let messageSection: HTMLElement | null = null;
  if (a.message) {
    messageSection = el(
      "div",
      "message",
      el("div", "message__h", "Message"),
      el("div", "message__body", a.message),
    );
  }

  let actions: HTMLElement | null = null;
  if (a.canResolve) {
    const btn = el("button", "btn", "Resolve alert") as HTMLButtonElement;
    btn.id = "resolve-btn";
    btn.addEventListener("click", async () => {
      if (!current?.canResolve) return;
      btn.disabled = true;
      btn.textContent = "Resolving…";
      try {
        // The card already holds the alert UID — resolving is the one write
        // action this card exposes.
        const result = await app.callServerTool({
          name: "datto_resolve_alert",
          arguments: { alertUid: current.alertUid },
        });
        if (result.isError) throw new Error("resolve failed");
        current = { ...current, status: "Resolved", canResolve: false };
        render(current);
      } catch {
        btn.disabled = false;
        btn.textContent = "Resolve alert";
      }
    });
    actions = el("div", "actions", btn);
  }

  const body = el(
    "div",
    "card__body",
    el("div", "brandrow", brandId, el("span", "alertid", `${a.alertUid.slice(0, 8)} · Datto RMM`)),
    el("h1", "", a.title),
    el("div", "badges", badge(a.priority, "badge--prio"), badge(a.status, "badge--status")),
    el(
      "div",
      "grid",
      field("Device", a.device),
      field("Site", a.site, true),
      field("Category", a.category),
      field("Created", a.createdAt && fmtDate(a.createdAt)),
      field("Resolved by", a.resolvedBy),
    ),
    messageSection,
    actions,
  );

  const root = document.getElementById("root")!;
  root.replaceChildren(el("div", "card", el("div", "card__bar"), body));
}

applyBrand();

// Must be set before connect() so the initial tool-result isn't missed.
app.ontoolresult = (result) => {
  const card = result._meta?.["dattormm-mcp/alert-card"] as AlertCard | undefined;
  const root = document.getElementById("root")!;
  if (card?.alertUid) render(card);
  else root.replaceChildren(el("p", "loading", "No alert to show."));
};

app.connect();
