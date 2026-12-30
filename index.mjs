#!/usr/bin/env node

import fs from "node:fs";
import os from "node:os";
import path from "node:path";

function fail(message) {
  console.error(message);
  process.exit(1);
}

if (fs.existsSync(".env.local")) {
  for (const line of fs.readFileSync(".env.local", "utf8").split("\n")) {
    const m = /^([A-Z0-9_]+)=(.*)$/.exec(line.trim());
    if (m && !process.env[m[1]])
      process.env[m[1]] = m[2].replace(/^(["'])(.*)\1$/, "$2");
  }
}

const KEY = process.env.STRIPE_ACCOUNTING_KEY;
if (!KEY) fail("Missing STRIPE_ACCOUNTING_KEY in the environment or .env.local");

const CONFIG_FILE = "stripe-bookkeeping.json";
if (!fs.existsSync(CONFIG_FILE))
  fail(`Missing ${CONFIG_FILE} in ${process.cwd()}`);
const {
  company: COMPANY,
  slug: SLUG,
  vatRate: VAT_RATE = 25,
  outDir: OUT_ROOT = "~/Desktop",
} = JSON.parse(fs.readFileSync(CONFIG_FILE, "utf8"));
if (!COMPANY) fail(`${CONFIG_FILE}: "company" is required`);
if (!/^[a-z0-9-]+$/.test(SLUG ?? ""))
  fail(`${CONFIG_FILE}: "slug" is required (a-z, 0-9 and -)`);

const VAT_BOX = { 25: 10, 12: 11, 6: 12 }[VAT_RATE];
if (!VAT_BOX) fail(`${CONFIG_FILE}: "vatRate" must be 25, 12 or 6`);
const VAT_SHARE = VAT_RATE / (100 + VAT_RATE);

const TZ = "Europe/Stockholm";
const CURRENCY = "sek";

const ITEMIZED_COLUMNS = [
  "balance_transaction_id",
  "created",
  "available_on",
  "currency",
  "gross",
  "fee",
  "net",
  "reporting_category",
  "description",
  "source_id",
  "invoice_number",
  "invoice_id",
  "subscription_id",
  "customer_id",
  "payment_method_type",
  "card_country",
];

const pad = (n) => String(n).padStart(2, "0");

function stockholmMidnight(y, m, d) {
  const utc = Date.UTC(y, m - 1, d);
  const offset = new Intl.DateTimeFormat("en", {
    timeZone: TZ,
    timeZoneName: "longOffset",
  })
    .formatToParts(new Date(utc))
    .find((p) => p.type === "timeZoneName").value;
  const [, sign, hh, mm] = /GMT([+-])(\d{2}):(\d{2})/.exec(offset) ?? [
    "",
    "+",
    "00",
    "00",
  ];
  const ms = (Number(hh) * 60 + Number(mm)) * 60000;
  return Math.floor((utc - (sign === "+" ? ms : -ms)) / 1000);
}
const nextMonth = (y, m) => (m === 12 ? [y + 1, 1] : [y, m + 1]);
const parseDate = (s) => s.split("-").map(Number);
const localDate = (unix) =>
  new Date(unix * 1000).toLocaleDateString("sv-SE", { timeZone: TZ });

const args = process.argv.slice(2);
const validArgs =
  args.length === 0 ||
  (args.length === 1 && /^(all|\d{4}-\d{2}(-\d{2})?)$/.test(args[0])) ||
  (args.length === 2 && args.every((a) => /^\d{4}-\d{2}-\d{2}$/.test(a)));
if (!validArgs)
  fail("Usage: stripe-bookkeeping [YYYY-MM | YYYY-MM-DD [YYYY-MM-DD] | all]");
let from, to, label;
if (args[0] === "all") {
  [from, to, label] = [0, Infinity, "allt"];
} else if (args.length === 0 || /^\d{4}-\d{2}$/.test(args[0])) {
  let y, m;
  if (args[0]) [y, m] = parseDate(args[0]);
  else {
    const [ny, nm] = parseDate(localDate(Date.now() / 1000));
    [y, m] = nm === 1 ? [ny - 1, 12] : [ny, nm - 1];
  }
  from = stockholmMidnight(y, m, 1);
  to = stockholmMidnight(...nextMonth(y, m), 1);
  label = `${y}-${pad(m)}`;
} else {
  from = stockholmMidnight(...parseDate(args[0]));
  if (args[1]) {
    const [y, m, d] = parseDate(args[1]);
    to = stockholmMidnight(y, m, d + 1);
  } else to = Infinity;
  label = `${args[0]}_${args[1] ?? "idag"}`;
}
async function stripe(url, body) {
  const res = await fetch(
    url.startsWith("https://") ? url : `https://api.stripe.com${url}`,
    {
      method: body ? "POST" : "GET",
      headers: {
        Authorization: `Bearer ${KEY}`,
        ...(body
          ? { "Content-Type": "application/x-www-form-urlencoded" }
          : {}),
      },
      body: body ? new URLSearchParams(body) : undefined,
    },
  );
  if (!res.ok) throw new Error(`${url}: ${res.status} ${await res.text()}`);
  return url.startsWith("https://files.") ? res.text() : res.json();
}

async function report(type, parameters) {
  const body = { report_type: type };
  for (const [k, v] of Object.entries(parameters)) {
    if (Array.isArray(v))
      v.forEach((x, i) => (body[`parameters[${k}][${i}]`] = x));
    else body[`parameters[${k}]`] = String(v);
  }
  let run = await stripe("/v1/reporting/report_runs", body);
  while (run.status === "pending") {
    await new Promise((ok) => setTimeout(ok, 3000));
    run = await stripe(`/v1/reporting/report_runs/${run.id}`);
  }
  if (run.status !== "succeeded") throw new Error(`${type}: ${run.error}`);
  return run.result ? stripe(run.result.url) : "";
}

function parseCsv(text) {
  const rows = [];
  let row = [];
  for (const [, quoted, plain, end] of text
    .trim()
    .matchAll(/(?:"((?:[^"]|"")*)"|([^,\r\n]*))(,|\r?\n|$)/g)) {
    row.push(quoted?.replace(/""/g, '"') ?? plain);
    if (end === ",") continue;
    rows.push(row);
    row = [];
    if (!end) break;
  }
  const [head, ...body] = rows;
  return body.map((r) => Object.fromEntries(head.map((h, i) => [h, r[i]])));
}

const csvField = (v) => `"${String(v ?? "").replace(/"/g, '""')}"`;
const kr = (n) =>
  (Math.round(n * 100) / 100 + 0).toLocaleString("sv-SE", {
    minimumFractionDigits: 2,
    maximumFractionDigits: 2,
  }) + " kr";

const outDir = path.join(
  OUT_ROOT.replace(/^~(?=\/|$)/, os.homedir()),
  `bokforing-${SLUG}-${label}`,
);
fs.mkdirSync(outDir, { recursive: true });
const save = (name, text) => {
  const target = path.join(outDir, name);
  fs.writeFileSync(target, text);
  console.log(`saved ${target}`);
};

const acct = await stripe("/v1/account");
const types = Object.fromEntries(
  (await stripe("/v1/reporting/report_types")).data.map((t) => [t.id, t]),
);
const dataEnd = Math.min(
  ...["balance_change_from_activity.itemized.3", "balance.summary.1"]
    .map((id) => types[id]?.data_available_end ?? Infinity),
);
function span(type) {
  const t = types[type];
  if (!t) return null;
  const start = Math.max(from, t.data_available_start);
  const end = Math.min(to, t.data_available_end, dataEnd);
  return start < end ? [start, end] : null;
}

const activitySpan = span("balance_change_from_activity.itemized.3");
const activityCsv = activitySpan
  ? await report("balance_change_from_activity.itemized.3", {
      interval_start: activitySpan[0],
      interval_end: activitySpan[1],
      timezone: TZ,
      columns: ITEMIZED_COLUMNS,
    })
  : "";
save("transaktioner-specificerade.csv", activityCsv);

const balanceSpan = span("balance.summary.1");
const balanceCsv = balanceSpan
  ? await report("balance.summary.1", {
      interval_start: balanceSpan[0],
      interval_end: balanceSpan[1],
      timezone: TZ,
    })
  : "";
save("saldo-sammanstallning.csv", balanceCsv);

const paid = [];
for (let after; ; ) {
  const q = new URLSearchParams({ limit: "100" });
  if (from > 0) q.set("arrival_date[gte]", String(from));
  if (Number.isFinite(to)) q.set("arrival_date[lt]", String(to));
  if (after) q.set("starting_after", after);
  const page = await stripe(`/v1/payouts?${q}`);
  paid.push(...page.data);
  if (!page.has_more) break;
  after = page.data.at(-1).id;
}
save(
  "utbetalningar.csv",
  [
    ["payout_id", "skapad", "ankomstdatum", "belopp", "valuta", "status"]
      .map(csvField)
      .join(","),
    ...paid.map((p) =>
      [
        p.id,
        localDate(p.created),
        localDate(p.arrival_date),
        (p.amount / 100).toFixed(2),
        p.currency.toUpperCase(),
        p.status,
      ]
        .map(csvField)
        .join(","),
    ),
  ].join("\n") + "\n",
);

const FEE_TYPE = "all_fees.vat_invoice_v2.itemized.2";
const feeMonths = [];
if (types[FEE_TYPE]) {
  const first = localDate(Math.max(from, types[FEE_TYPE].data_available_start));
  const last = localDate(Math.min(to, types[FEE_TYPE].data_available_end) - 1);
  let [y, m] = parseDate(first);
  const [ly, lm] = parseDate(last);
  while (y < ly || (y === ly && m <= lm)) {
    feeMonths.push(`${y}-${pad(m)}`);
    [y, m] = nextMonth(y, m);
  }
}
const feeLines = [];
const feeMissing = [];
for (const month of feeMonths) {
  const csv = await report(FEE_TYPE, { tax_invoice_month: month });
  save(`stripe-avgifter-${month}.csv`, csv);
  const parsed = parseCsv(csv);
  feeLines.push(...parsed.map((r) => ({ ...r, month })));
  if (!parsed.length) feeMissing.push(month);
}

const allRows = parseCsv(activityCsv);
const rows = allRows.filter((r) => r.currency.toLowerCase() === CURRENCY);
const otherCurrencies = [
  ...new Set(
    [...allRows, ...paid]
      .map((r) => r.currency.toLowerCase())
      .filter((c) => c !== CURRENCY),
  ),
];
const byCat = {};
for (const r of rows) {
  const t = (byCat[r.reporting_category] ??= { n: 0, gross: 0, fee: 0 });
  t.n++;
  t.gross += Number(r.gross);
  t.fee += Number(r.fee);
}
const gross = (cat) => byCat[cat]?.gross ?? 0;
const charged = gross("charge");
const refunded = -gross("refund");
const disputed = -(gross("dispute") + gross("dispute_reversal"));
const net = charged - refunded - disputed;
const fees =
  Object.values(byCat).reduce((s, t) => s + t.fee, 0) - gross("fee");
const landedPayouts = paid.filter(
  (p) => p.status === "paid" && p.currency === CURRENCY,
);
const landed = landedPayouts.reduce((s, p) => s + p.amount / 100, 0);

const methods = {};
for (const r of rows.filter((r) => r.reporting_category === "charge")) {
  const k = r.payment_method_type || "okänd";
  methods[k] = (methods[k] ?? 0) + Number(r.gross);
}
const foreign = rows.filter(
  (r) =>
    r.reporting_category === "charge" &&
    r.card_country &&
    r.card_country !== "SE",
);

const balance = parseCsv(balanceCsv);
const balanceOf = (cat) => {
  const r = balance.find((b) => b.category === cat && b.currency.toLowerCase() === CURRENCY);
  return r ? Number(r.net_amount) : null;
};

const feeByMonth = {};
for (const l of feeLines) {
  const f = (feeByMonth[l.month] ??= {});
  const k = l.feature_name || l.fee_description || "övrigt";
  const v = (f[k] ??= { amount: 0, tax: 0 });
  v.amount += Number(l.amount);
  v.tax += Number(l.tax);
}

const range = activitySpan
  ? `${localDate(activitySpan[0])} – ${localDate(activitySpan[1] - 1)}`
  : "ingen data i perioden";

const lines = [
  `Stripe-underlag, ${COMPANY} – ${label}`,
  `Stripe-konto ${acct.id}, ${range} (svensk tid)`,
  "",
  "Filer:",
  "  transaktioner-specificerade.csv  varje transaktion, med fakturanummer och betalsätt",
  "  saldo-sammanstallning.csv        in-/utgående saldo hos Stripe, för avstämning",
  "  utbetalningar.csv                utbetalningar till banken, med ankomstdatum",
  "  stripe-avgifter-ÅÅÅÅ-MM.csv      underlag för Stripes avgiftsfaktura per månad",
  "",
  "Försäljning",
  `  Debiterat:                          ${kr(charged)}  (${byCat.charge?.n ?? 0} st)`,
  ...Object.entries(methods).map(
    ([k, v]) => `    varav ${(k + ":").padEnd(30)}${kr(v)}`,
  ),
  `  Återbetalt:                         ${kr(refunded)}  (${byCat.refund?.n ?? 0} st)`,
  ...(disputed
    ? [`  Tvister (chargebacks):              ${kr(disputed)}`]
    : []),
  `  Netto inkl. moms:                   ${kr(net)}`,
  `  Försäljning exkl. moms (ruta 05):   ${kr(net * (1 - VAT_SHARE))}`,
  `${`  Utgående moms ${VAT_RATE} % (ruta ${VAT_BOX}):`.padEnd(38)}${kr(net * VAT_SHARE)}`,
  "",
  `Momsen är räknad som ${(VAT_SHARE * 100).toLocaleString("sv-SE", { maximumFractionDigits: 2 })} % av nettot (alla priser är inklusive ${VAT_RATE} % moms);`,
  "återbetalningar minskar försäljning och moms i den månad de görs.",
  ...(foreign.length
    ? [
        `OBS: ${foreign.length} betalning(ar) med kort utfärdat utanför Sverige (${[...new Set(foreign.map((r) => r.card_country))].join(", ")}) – se card_country.`,
      ]
    : []),
  ...(otherCurrencies.length
    ? [
        `OBS: belopp i ${otherCurrencies.join(", ").toUpperCase()} ingår inte i sammanställningen – se CSV-filerna.`,
      ]
    : []),
  "",
  "Stripes avgifter",
  `  Totalt dragna från saldot:          ${kr(fees)}`,
  ...Object.entries(feeByMonth).flatMap(([month, f]) => [
    `  Avgiftsfaktura ${month}:`,
    ...Object.entries(f).map(
      ([k, v]) =>
        `    ${(k + ":").padEnd(32)}${kr(v.amount)}  (moms ${kr(v.tax)})`,
    ),
  ]),
  ...feeMissing.map(
    (m) =>
      `  Avgiftsfaktura ${m}: inte utfärdad än – Stripe skapar den efter månadsskiftet; kör om exporten då.`,
  ),
  "  Avgiftsfakturan räknas på när avgiften uppstod, transaktionslistan på",
  "  när den drogs – små skillnader vid månadsskiften är väntade.",
  "  OBS: Stripe debiterar normalt ingen moms på avgifter till svenska företag.",
  "  Eventuell omvänd betalningsskyldighet är inte beräknad här – stäm av med",
  "  din redovisningskonsult.",
  "",
  "Saldo och utbetalningar",
  ...(balanceOf("starting_balance") !== null
    ? [`  Ingående saldo hos Stripe:          ${kr(balanceOf("starting_balance"))}`]
    : []),
  ...(balanceOf("payouts") !== null
    ? [`  Utbetalningar dragna från saldot:   ${kr(-balanceOf("payouts"))}  (efter skapandedatum)`]
    : []),
  `  Utbetalt till bank:                 ${kr(landed)}  (${landedPayouts.length} st efter ankomstdatum, se utbetalningar.csv)`,
  ...(balanceOf("ending_balance") !== null
    ? [`  Utgående saldo hos Stripe:          ${kr(balanceOf("ending_balance"))}`]
    : []),
  "  Pengar som inte betalats ut ligger kvar som saldo hos Stripe.",
  "",
  "Stripes avgiftsfakturor som PDF finns i Dashboard, Settings → Documents.",
];

save("LASMIG.txt", lines.join("\n") + "\n");
console.log(`\n${outDir}`);
