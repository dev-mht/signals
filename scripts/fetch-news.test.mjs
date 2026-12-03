// Vérifications de scripts/fetch-news.mjs. À lancer chez toi : node --test scripts/fetch-news.test.mjs
import assert from "node:assert/strict";
import { test } from "node:test";
import { canonicalUrl, clean, decodeEntities, idFor, isNoise, isRelevant, isUrgent, matchesTrump, mergeItems, parseFeed, safeUrl, titleKey } from "./fetch-news.mjs";

const RSS = `<?xml version="1.0"?>
<rss version="2.0"><channel><title>Test</title>
<item>
  <title><![CDATA[Trump family's World Liberty &amp; USD1 slip below peg - CoinDesk]]></title>
  <link>https://example.com/a?utm_source=x</link>
  <pubDate>Sat, 28 Nov 2026 07:30:00 GMT</pubDate>
  <source url="https://coindesk.com">CoinDesk</source>
  <description>&lt;p&gt;Le résumé &lt;b&gt;court&lt;/b&gt;&lt;/p&gt;</description>
</item>
<item>
  <title>Bitcoin &#8212; weekly wrap</title>
  <link>https://example.com/b</link>
  <dc:date>2026-11-28T08:00:00Z</dc:date>
</item>
</channel></rss>`;

const ATOM = `<feed xmlns="http://www.w3.org/2005/Atom">
<entry>
  <title type="html">Atom title</title>
  <link rel="alternate" href="https://example.com/atom?id=1&amp;utm_medium=z"/>
  <updated>2026-11-28T09:00:00Z</updated>
  <summary>Atom summary</summary>
</entry>
</feed>`;

test("parseFeed lit un flux RSS", () => {
	const items = parseFeed(RSS);
	assert.equal(items.length, 2);
	assert.equal(items[0].title, "Trump family's World Liberty & USD1 slip below peg");
	assert.equal(items[0].source, "CoinDesk");
	assert.equal(items[0].url, "https://example.com/a?utm_source=x");
	assert.equal(items[0].summary, "Le résumé court");
	assert.equal(items[0].publishedAt, Date.parse("2026-11-28T07:30:00Z"));
	assert.equal(items[1].title, "Bitcoin — weekly wrap");
	assert.equal(items[1].publishedAt, Date.parse("2026-11-28T08:00:00Z"));
});

test("parseFeed lit un flux Atom", () => {
	const items = parseFeed(ATOM);
	assert.equal(items.length, 1);
	assert.equal(items[0].title, "Atom title");
	assert.equal(items[0].url, "https://example.com/atom?id=1&utm_medium=z");
	assert.equal(items[0].publishedAt, Date.parse("2026-11-28T09:00:00Z"));
});

test("parseFeed ignore les éléments sans titre ou avec un lien dangereux", () => {
	const xml = `<rss><channel>
<item><title>Bon</title><link>https://example.com/ok</link></item>
<item><title>Piège</title><link>javascript:alert(1)</link></item>
<item><title></title><link>https://example.com/vide</link></item>
</channel></rss>`;
	const items = parseFeed(xml);
	assert.equal(items.length, 1);
	assert.equal(items[0].title, "Bon");
	assert.equal(items[0].publishedAt, 0);
});

test("decodeEntities et clean", () => {
	assert.equal(decodeEntities("AT&amp;T &lt;3 &#65;&#x42; &unknown;"), "AT&T <3 AB &unknown;");
	assert.equal(clean("<b>Gras</b>  et   <i>italique</i>"), "Gras et italique");
	assert.equal(clean("BTC <$90K"), "BTC <$90K");
});

test("matchesTrump", () => {
	assert.equal(matchesTrump("World Liberty Financial token falls"), true);
	assert.equal(matchesTrump("USD1 depeg"), true);
	assert.equal(matchesTrump("The $TRUMP memecoin rallies"), true);
	assert.equal(matchesTrump("Trump says bitcoin reserve is coming"), true);
	assert.equal(matchesTrump("Trump pardons CZ"), true);
	assert.equal(matchesTrump("Justin Sun sues World Liberty"), true);
	assert.equal(matchesTrump("Trump announces new tariffs"), false);
	assert.equal(matchesTrump("Ethereum upgrade goes live"), false);
	assert.equal(matchesTrump("A trumpet player wins award for crypto art"), false);
});

test("isUrgent", () => {
	assert.equal(isUrgent("USD1 depegs after sell-off"), true);
	assert.equal(isUrgent("Exchange to delist WLFI"), true);
	assert.equal(isUrgent("Exchange hacked for $20M"), true);
	assert.equal(isUrgent("Trump family's World Liberty & USD1 slip below peg"), true);
	assert.equal(isUrgent("Bitcoin steady as traders wait for Fed"), false);
});

test("safeUrl", () => {
	assert.equal(safeUrl("https://example.com/x"), "https://example.com/x");
	assert.equal(safeUrl("javascript:alert(1)"), "");
	assert.equal(safeUrl("data:text/html,hi"), "");
	assert.equal(safeUrl("pas une adresse"), "");
});

test("canonicalUrl retire le suivi et le #", () => {
	assert.equal(canonicalUrl("https://Example.com/a/?utm_source=x&id=2#top"), "https://example.com/a/?id=2");
	assert.equal(canonicalUrl("https://example.com/a/?utm_source=x"), "https://example.com/a");
	assert.equal(canonicalUrl("https://example.com/a?fbclid=1"), canonicalUrl("https://example.com/a"));
});

test("idFor et titleKey", () => {
	const a = { url: "https://example.com/a?utm_source=x" };
	const b = { url: "https://example.com/a" };
	assert.equal(idFor(a), idFor(b));
	assert.equal(idFor(a).length, 12);
	assert.equal(titleKey("USD1 — Depeg!  "), titleKey("usd1 depeg"));
});

const DAY = 24 * 3600 * 1000;
const mk = (n, over = {}) => ({ id: `id${n}`, title: `Titre ${n}`, url: `https://example.com/${n}`, source: "S", feed: "f", summary: "", urgent: false, publishedAt: 1_000_000 - n, firstSeen: 5, ...over });

test("mergeItems garde firstSeen, trie, retire le trop vieux", () => {
	const now = 1_000_000 + 10;
	const old = [mk(1), mk(2, { publishedAt: now - 8 * DAY })];
	const fresh = [mk(1, { firstSeen: 99 }), mk(3)];
	const out = mergeItems(old, fresh, now);
	assert.deepEqual(out.map((i) => i.id), ["id1", "id3"]);
	assert.equal(out[0].firstSeen, 5);
	assert.equal(out[1].firstSeen, now);
});

test("mergeItems fusionne un même titre et préfère le lien direct", () => {
	const now = 2_000_000;
	const g = mk(1, { id: "g", url: "https://news.google.com/rss/articles/abc", title: "USD1 slips below peg", firstSeen: 100, publishedAt: now - 5 });
	const d = mk(2, { id: "d", url: "https://coindesk.com/x", title: "USD1 slips below peg!", firstSeen: 300, publishedAt: now - 4 });
	const out = mergeItems([g], [d], now);
	assert.equal(out.length, 1);
	assert.equal(out[0].id, "d");
	assert.equal(out[0].firstSeen, 100);
});

test("isRelevant écarte le bruit de la chaîne WLFI et les titres sans rapport", () => {
	assert.equal(isRelevant("Florence M. Dorsey Obituary (1921 - 2026) - Frankfort, IN - WLFI"), false);
	assert.equal(isRelevant("How much does waiting to claim Social Security increase your monthly benefit?"), false);
	assert.equal(isRelevant("META_TITLE_QUOTE"), false);
	assert.equal(isRelevant("YANG BNB(@Trader_Master_Vip)'s insights"), false);
	assert.equal(isRelevant("5.0-magnitude earthquake shakes Southern California"), false);
	assert.equal(isRelevant("US oligarchs enriched by 'transactional' Trump face fierce scrutiny"), false);
	assert.equal(isRelevant("WLFI Tumbles 57% in a Day to Record Low"), true);
	assert.equal(isRelevant("World Liberty Financial faces scrutiny after USD1 slips to 94 cents"), true);
	assert.equal(isRelevant("Justin Sun Demands Regulators Probe Trump-Backed WLFI Project"), true);
	assert.equal(isRelevant("Trump's DJT Stock, TRUMP Memecoin and WLFI Token All Sink to Lows"), true);
	assert.equal(isRelevant("Trump pardons CZ"), true);
	assert.equal(isRelevant("Trumps’ Crypto Token Sinks 50% as Billionaire Ups Attack"), true);
	assert.equal(isRelevant("The Bitcoin Reserve Bill Heads to the House Floor"), true);
});

test("isNoise écarte les titres bidon mais pas la crypto générale", () => {
	assert.equal(isNoise("Florence M. Dorsey Obituary - Frankfort, IN - WLFI"), true);
	assert.equal(isNoise("META_TITLE_QUOTE"), true);
	assert.equal(isNoise("Ethereum upgrade goes live"), false);
	assert.equal(isNoise("Bitcoin ETF inflows hit a record"), false);
});

test("mergeItems : les titres crypto non-Trump ont leur propre plafond", () => {
	const now = 5_000_000;
	const trumpItems = Array.from({ length: 5 }, (_, i) => mk(i, { trump: true, title: `Trump ${i}`, publishedAt: now - 1000 - i }));
	const otherItems = Array.from({ length: 400 }, (_, i) => mk(100 + i, { trump: false, title: `Autre ${i}`, publishedAt: now - i }));
	const out = mergeItems([], [...trumpItems, ...otherItems], now);
	assert.equal(out.filter((i) => i.trump === true).length, 5);
	assert.equal(out.filter((i) => i.trump === false).length, 300);
});
