// Collecte des actualités pour la page news.html.
//
// Lancé par .github/workflows/news.yml toutes les 10 minutes : il lit des flux RSS publics côté serveur
// (le navigateur ne peut pas les lire lui-même, à cause du CORS), garde les titres utiles et écrit data/news.json.
// Node 20 ou plus, aucune dépendance. Aucune clé, aucun secret : tout ce qui est lu et écrit est public.
//
// Usage : node scripts/fetch-news.mjs [--out data/news.json]

import { createHash } from "node:crypto";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { dirname } from "node:path";
import { pathToFileURL } from "node:url";

const MAX_ITEMS = 400; // titres Trump / WLFI / USD1 gardés
const MAX_OTHER = 300; // autres titres crypto gardés (comptés à part pour ne jamais évincer les titres Trump)
const MAX_AGE_MS = 7 * 24 * 3600 * 1000;
const FETCH_TIMEOUT_MS = 15_000;
const MAX_BODY_CHARS = 3_000_000;
const SUMMARY_MAX = 600;
const TITLE_MAX = 300;
const REFRESH_EVERY_MS = 60 * 60 * 1000; // sans nouveau titre, le fichier n'est réécrit qu'une fois par heure
const USER_AGENT = "Mozilla/5.0 (compatible; CEDSignalsNews/1.0; +https://signals.apexpad.io)";

function googleNews(query) {
	return `https://news.google.com/rss/search?q=${encodeURIComponent(query)}&hl=en-US&gl=US&ceid=US:en`;
}

// `trusted` : recherche Google News déjà ciblée sur Trump / WLFI / USD1 : on garde ses titres s'ils passent isRelevant.
// Sinon (sites crypto généralistes) : on garde TOUS les titres crypto, et ceux qui parlent de Trump sont marqués
// `trump: true` (voir matchesTrump). La page news.html choisit ensuite ce qu'elle affiche.
export const FEEDS = [
	{ id: "gn-wlfi", label: "Google News", url: googleNews('"World Liberty Financial" OR WLFI OR USD1 when:7d'), trusted: true },
	{
		id: "gn-trump-crypto",
		label: "Google News",
		url: googleNews('Trump (crypto OR memecoin OR stablecoin OR "bitcoin reserve") when:7d'),
		trusted: true,
	},
	{
		id: "gn-sun-wlfi",
		label: "Google News",
		url: googleNews('"Justin Sun" ("World Liberty" OR WLFI OR USD1) when:7d'),
		trusted: true,
	},
	{ id: "coindesk", label: "CoinDesk", url: "https://www.coindesk.com/arc/outboundfeeds/rss", trusted: false },
	{ id: "cointelegraph", label: "Cointelegraph", url: "https://cointelegraph.com/rss", trusted: false },
	{ id: "theblock", label: "The Block", url: "https://www.theblock.co/rss.xml", trusted: false },
	{ id: "decrypt", label: "Decrypt", url: "https://decrypt.co/feed", trusted: false },
	{ id: "cryptoslate", label: "CryptoSlate", url: "https://cryptoslate.com/feed/", trusted: false },
];

// ---------------------------------------------------------------------------------------------------------------
// Lecture d'un flux RSS ou Atom (sans bibliothèque : on ne garde que les champs utiles)
// ---------------------------------------------------------------------------------------------------------------

const ENTITIES = { amp: "&", lt: "<", gt: ">", quot: '"', apos: "'", nbsp: " " };

export function decodeEntities(text) {
	return text.replace(/&(#x[0-9a-f]+|#[0-9]+|[a-z]+);/gi, (whole, body) => {
		if (body[0] === "#") {
			const code = body[1] === "x" || body[1] === "X" ? Number.parseInt(body.slice(2), 16) : Number.parseInt(body.slice(1), 10);
			if (!Number.isInteger(code) || code <= 0 || code > 0x10ffff || (code >= 0xd800 && code <= 0xdfff)) return "";
			return String.fromCodePoint(code);
		}
		const known = ENTITIES[body.toLowerCase()];
		return known === undefined ? whole : known;
	});
}

// Texte brut : entités décodées, balises HTML retirées, espaces réduits. Une « balise » commence par une lettre,
// « / » ou « ! » : « BTC <$90K » et « <3 » restent intacts.
export function clean(text) {
	return decodeEntities(String(text ?? ""))
		.replace(/<\/?[a-z!][^>]*>/gi, " ")
		.replace(/\s+/g, " ")
		.trim();
}

function cut(text, max) {
	return text.length <= max ? text : `${text.slice(0, max - 1).trimEnd()}…`;
}

// Contenu d'un élément : <![CDATA[ ... ]]> est déballé, le reste est gardé tel quel (clean() décodera).
function unwrap(raw) {
	return raw.replace(/<!\[CDATA\[([\s\S]*?)\]\]>/g, "$1");
}

function tagText(block, name) {
	const n = name.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
	const m = new RegExp(`<${n}(?:\\s[^>]*)?>([\\s\\S]*?)</${n}>`, "i").exec(block);
	return m ? unwrap(m[1]) : "";
}

function linkOf(block) {
	// RSS : <link>https://…</link>
	const text = /<link(?:\s[^>]*)?>([^<]+)<\/link>/i.exec(block);
	if (text && text[1].trim()) return decodeEntities(unwrap(text[1]).trim());
	// Atom : <link rel="alternate" href="https://…"/> (on préfère « alternate » ou l'absence de rel)
	const tags = block.match(/<link\b[^>]*>/gi) || [];
	let fallback = "";
	for (const t of tags) {
		const href = /\shref\s*=\s*["']([^"']+)["']/i.exec(t);
		if (!href) continue;
		const rel = /\srel\s*=\s*["']([^"']+)["']/i.exec(t);
		if (!rel || rel[1].toLowerCase() === "alternate") return decodeEntities(href[1].trim());
		if (!fallback) fallback = decodeEntities(href[1].trim());
	}
	return fallback;
}

function dateOf(block) {
	for (const name of ["pubDate", "published", "updated", "dc:date"]) {
		const raw = tagText(block, name).trim();
		if (!raw) continue;
		const t = Date.parse(raw);
		if (Number.isFinite(t)) return t;
	}
	return 0;
}

export function safeUrl(url) {
	try {
		const u = new URL(String(url).trim());
		return u.protocol === "http:" || u.protocol === "https:" ? String(url).trim() : "";
	} catch {
		return "";
	}
}

export function parseFeed(xml) {
	const blocks = xml.match(/<item\b[\s\S]*?<\/item>|<entry\b[\s\S]*?<\/entry>/gi) || [];
	const items = [];
	for (const block of blocks) {
		const source = cut(clean(tagText(block, "source")), 80);
		let title = clean(tagText(block, "title"));
		if (source && title.endsWith(` - ${source}`)) title = title.slice(0, -(source.length + 3)).trimEnd();
		const url = safeUrl(linkOf(block));
		if (!title || !url) continue;
		const summary = clean(tagText(block, "description") || tagText(block, "summary") || tagText(block, "content:encoded") || tagText(block, "content"));
		items.push({
			title: cut(title, TITLE_MAX),
			url,
			source,
			publishedAt: dateOf(block),
			summary: cut(summary, SUMMARY_MAX),
		});
	}
	return items;
}

// ---------------------------------------------------------------------------------------------------------------
// Filtre : de quoi parle-t-on, et est-ce urgent ?
// ---------------------------------------------------------------------------------------------------------------

// Sujets qui suffisent à eux seuls.
const STRONG = /\bworld liberty\b|\bWLFI\b|\bUSD1\b|\$TRUMP\b|\bofficial trump\b|\btrump (meme ?coin|coin|token)\b/i;
// « Trump » seul ne suffit pas : il faut aussi un mot de crypto.
const CRYPTO = /\b(crypto\w*|bitcoin|btc|ether(eum)?|stablecoins?|meme ?coins?|tokens?|blockchain|digital assets?|binance|coinbase|CZ|SEC|CFTC|defi|altcoins?|genius act|clarity act|strategic reserve|bitcoin reserve)\b/i;

export function matchesTrump(title) {
	const t = String(title);
	if (STRONG.test(t)) return true;
	return /\btrumps?\b/i.test(t) && CRYPTO.test(t);
}

// Mots du sujet (pour les recherches Google News, qui ramènent parfois des articles sans rapport).
const TOPIC = /\b(crypto\w*|bitcoin|btc|ether(?:eum)?|stablecoins?|meme ?coins?|coins?|tokens?|blockchain|digital assets?|defi|binance|coinbase|justin sun|tron|trx|memecoin|world liberty|wlfi|usd1)\b/i;
// « WLFI » est aussi une chaîne de télé de l'Indiana : nécrologies, faits divers, Sécurité sociale, titres bidon.
const NOISE = /\bobituar\w*|\bsocial security\b|\b(?:west )?lafayette\b|frankfort, in\b|\bpurdue\b|META_TITLE|'s insights\b/i;
const CRYPTO_WORD = /\b(token|coin|crypto\w*|stablecoin|usd1|world liberty|bitcoin|memecoin)\b/i;

// Bruit d'un site généraliste (titres bidon, homonymes) : écarté même en mode « toute la crypto ».
export function isNoise(title) {
	const t = String(title);
	return NOISE.test(t) && !CRYPTO_WORD.test(t);
}

// Un titre est utile s'il parle du sujet, et n'est pas du bruit sans mot de crypto.
export function isRelevant(title) {
	const t = String(title);
	if (NOISE.test(t) && !CRYPTO_WORD.test(t)) return false;
	if (matchesTrump(t) || /\bbitcoin reserve\b/i.test(t)) return true;
	return TOPIC.test(t) && /\b(trumps?|wlfi|world liberty|usd1|justin sun)\b/i.test(t);
}

const URGENT =
	/\b(de-?peg\w*|delist\w*|hack(?:ed|s)?|exploit(?:ed|s)?|drain(?:ed|s)?|rug ?pull\w*|bankrupt\w*|insolven\w*|freez\w*|frozen|blacklist\w*|halt(?:ed|s)?|suspend\w*|subpoena\w*|indict\w*|arrest\w*|lawsuit|sues?|sued|crash\w*|plunge\w*|emergency)\b|below (?:its |the )?peg|loses? (?:its )?peg/i;

export function isUrgent(title) {
	return URGENT.test(String(title));
}

// ---------------------------------------------------------------------------------------------------------------
// Identité d'un titre, fusion avec l'existant
// ---------------------------------------------------------------------------------------------------------------

const TRACKING = new Set(["fbclid", "gclid", "mc_cid", "mc_eid", "ref", "ref_src", "cmpid", "ocid"]);

export function canonicalUrl(url) {
	try {
		const u = new URL(url);
		u.hash = "";
		u.hostname = u.hostname.toLowerCase();
		for (const k of [...u.searchParams.keys()]) {
			if (k.toLowerCase().startsWith("utm_") || TRACKING.has(k.toLowerCase())) u.searchParams.delete(k);
		}
		let s = u.toString();
		if (u.pathname !== "/" && s.endsWith("/") && !u.search) s = s.slice(0, -1);
		return s;
	} catch {
		return String(url);
	}
}

export function idFor(item) {
	return createHash("sha1").update(canonicalUrl(item.url)).digest("hex").slice(0, 12);
}

export function titleKey(title) {
	const k = String(title)
		.toLowerCase()
		.normalize("NFKD")
		.replace(/[^a-z0-9]+/g, " ")
		.trim();
	return k || String(title).toLowerCase().trim();
}

const isGoogle = (url) => /^https?:\/\/news\.google\.com\//i.test(url);

// old : items déjà enregistrés ; fresh : items lus à l'instant (avec id, urgent, feed). Renvoie la liste à publier.
export function mergeItems(old, fresh, now) {
	const byId = new Map();
	for (const it of old) byId.set(it.id, it);
	for (const it of fresh) {
		const prev = byId.get(it.id);
		byId.set(it.id, { ...it, firstSeen: prev ? prev.firstSeen : now });
	}
	const recent = [...byId.values()].filter((it) => it.publishedAt >= now - MAX_AGE_MS);

	// Un même titre vu par plusieurs flux ne compte qu'une fois : on préfère le lien direct à celui de Google News,
	// et on garde la plus ancienne « première vue » pour ne pas redéclencher une alerte.
	const groups = new Map();
	for (const it of recent) {
		const k = titleKey(it.title);
		const g = groups.get(k);
		if (!g) groups.set(k, [it]);
		else g.push(it);
	}
	const kept = [];
	for (const g of groups.values()) {
		const best = g.find((it) => !isGoogle(it.url)) || g[0];
		kept.push({ ...best, firstSeen: Math.min(...g.map((it) => it.firstSeen)) });
	}
	kept.sort((a, b) => b.publishedAt - a.publishedAt || a.id.localeCompare(b.id));
	// deux plafonds séparés : les titres Trump (ou sans marque, anciens fichiers) et les autres titres crypto
	const trump = kept.filter((it) => it.trump !== false).slice(0, MAX_ITEMS);
	const other = kept.filter((it) => it.trump === false).slice(0, MAX_OTHER);
	return [...trump, ...other].sort((a, b) => b.publishedAt - a.publishedAt || a.id.localeCompare(b.id));
}

// ---------------------------------------------------------------------------------------------------------------
// Programme principal
// ---------------------------------------------------------------------------------------------------------------

async function fetchText(url) {
	const ctl = new AbortController();
	const timer = setTimeout(() => ctl.abort(), FETCH_TIMEOUT_MS);
	try {
		const res = await fetch(url, {
			signal: ctl.signal,
			redirect: "follow",
			headers: { "user-agent": USER_AGENT, accept: "application/rss+xml, application/atom+xml, application/xml, text/xml;q=0.9, */*;q=0.5" },
		});
		if (!res.ok) throw new Error(`HTTP ${res.status}`);
		const body = await res.text();
		if (body.length > MAX_BODY_CHARS) throw new Error("réponse trop grande");
		return body;
	} finally {
		clearTimeout(timer);
	}
}

async function readOld(path) {
	try {
		const data = JSON.parse(await readFile(path, "utf8"));
		return {
			generatedAt: Number(data.generatedAt) || 0,
			items: Array.isArray(data.items) ? data.items.filter((it) => it && it.id && it.title && it.url) : [],
		};
	} catch {
		return { generatedAt: 0, items: [] };
	}
}

async function main() {
	const outIdx = process.argv.indexOf("--out");
	const out = outIdx > 0 && process.argv[outIdx + 1] ? process.argv[outIdx + 1] : "data/news.json";
	const now = Date.now();
	const old = await readOld(out);

	const fresh = [];
	const status = [];
	for (const feed of FEEDS) {
		try {
			const body = await fetchText(feed.url);
			const parsed = parseFeed(body);
			if (!parsed.length) console.log(`VIDE ${feed.id} : début de la réponse (${body.length} caractères) : ${body.slice(0, 200).replace(/\s+/g, " ")}`);
			let kept = 0;
			for (const raw of parsed) {
				const trump = isRelevant(raw.title) && (feed.trusted || matchesTrump(raw.title));
				if (!trump && (feed.trusted || isNoise(raw.title))) continue;
				const publishedAt = raw.publishedAt > 0 ? Math.min(raw.publishedAt, now) : now;
				// l'alarme « urgent » ne concerne que Trump / WLFI / USD1 ; le résumé n'est gardé que pour eux (fichier plus léger)
				const item = { ...raw, summary: trump ? raw.summary : "", publishedAt, source: raw.source || feed.label, feed: feed.id, trump, urgent: trump && isUrgent(raw.title) };
				item.id = idFor(item);
				fresh.push(item);
				kept++;
			}
			status.push({ id: feed.id, ok: true, read: parsed.length, kept });
		} catch (e) {
			status.push({ id: feed.id, ok: false, error: String(e && e.message ? e.message : e).slice(0, 120) });
		}
	}

	for (const s of status) console.log(`${s.ok ? "OK " : "ERR"} ${s.id}${s.ok ? ` : ${s.kept}/${s.read} gardés` : ` : ${s.error}`}`);
	if (status.every((s) => !s.ok)) {
		console.error("Aucun flux lisible : le fichier n'est pas modifié.");
		process.exitCode = 1;
		return;
	}

	// les titres hors sujet déjà enregistrés par une version précédente du filtre sont retirés
	// les titres Trump déjà enregistrés par une version précédente du filtre sont revérifiés ; les autres sont gardés
	const items = mergeItems(old.items.filter((it) => it.trump === false || isRelevant(it.title)), fresh, now);
	const unchanged = JSON.stringify(items) === JSON.stringify(old.items);
	if (unchanged && now - old.generatedAt < REFRESH_EVERY_MS) {
		console.log("Rien de nouveau : fichier inchangé.");
		return;
	}
	const payload = { version: 1, generatedAt: now, feeds: status, items };
	await mkdir(dirname(out), { recursive: true });
	await writeFile(out, `${JSON.stringify(payload)}\n`, "utf8");
	console.log(`${items.length} titres écrits dans ${out}.`);
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
	main().catch((e) => {
		console.error(e);
		process.exitCode = 1;
	});
}
