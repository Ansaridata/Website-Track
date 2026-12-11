/**
 * Regulatory, Jobs & Clinical News Tracker
 * GitHub Actions scraper (Node.js 20+, zero external dependencies)
 */

import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';

const SOURCES_PATH = path.resolve('sources.json');
const DATA_PATH = path.resolve('data/updates.json');
const MAX_STORED_ITEMS = 800;
const BATCH_SIZE = 10;
const FETCH_TIMEOUT_MS = 20000;

const DEFAULT_HEADERS = {
  'User-Agent':
    'Mozilla/5.0 (Windows NT 10.0; Win64; x64) ' +
    'AppleWebKit/537.36 (KHTML, like Gecko) ' +
    'Chrome/124.0.0.0 Safari/537.36',
  Accept: 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8'
};

const GENERIC_ICON_PATTERN =
  /(?:^|\/|_|-)(?:pdf|icon|logo|download|spacer|arrow|bullet|doc|file|new\.gif)(?:[_.-]|$)|\.ico(?:$|\?)|\.svg(?:$|\?)|pdf[_-]?icon/i;

function formatIstTimestamp(date = new Date()) {
  const parts = new Intl.DateTimeFormat('en-GB', {
    timeZone: 'Asia/Kolkata',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    hour12: false
  }).formatToParts(date);

  const get = (type) => parts.find((p) => p.type === type)?.value || '';
  return `${get('year')}-${get('month')}-${get('day')} ${get('hour')}:${get('minute')}`;
}

function readJsonSafe(filePath, fallback) {
  try {
    if (!fs.existsSync(filePath)) return fallback;
    return JSON.parse(fs.readFileSync(filePath, 'utf8'));
  } catch (err) {
    console.warn(`Could not parse ${filePath}, using fallback:`, err.message);
    return fallback;
  }
}

async function fetchText(url) {
  const response = await fetch(url, {
    redirect: 'follow',
    headers: DEFAULT_HEADERS,
    signal: AbortSignal.timeout(FETCH_TIMEOUT_MS)
  });

  if (response.status >= 200 && response.status < 400) {
    return await response.text();
  }
  return '';
}

async function fetchPubMedFallback(rawUrl) {
  const items = [];
  try {
    let term = 'clinical+trial+oncology+OR+CAR-T';
    const termMatch = /[?&]term=([^&]+)/i.exec(rawUrl);
    if (termMatch && termMatch[1]) {
      term = termMatch[1];
    }

    const esearchUrl =
      'https://eutils.ncbi.nlm.nih.gov/entrez/eutils/esearch.fcgi' +
      `?db=pubmed&term=${term}&retmode=json&retmax=15&sort=date`;

    const searchText = await fetchText(esearchUrl);
    if (!searchText) return items;

    const searchData = JSON.parse(searchText);
    const idList = searchData?.esearchresult?.idlist || [];
    if (idList.length === 0) return items;

    const esummaryUrl =
      'https://eutils.ncbi.nlm.nih.gov/entrez/eutils/esummary.fcgi' +
      `?db=pubmed&id=${idList.join(',')}&retmode=json`;

    const summaryText = await fetchText(esummaryUrl);
    if (!summaryText) return items;

    const summaryData = JSON.parse(summaryText);
    const resultObject = summaryData?.result || {};

    for (const pmid of idList) {
      const doc = resultObject[pmid];
      if (!doc || !doc.title) continue;

      const authors = (doc.authors || [])
        .map((author) => author.name)
        .slice(0, 3)
        .join(', ');

      const journal = doc.fulljournalname || doc.source || 'PubMed Journal';

      items.push({
        title: cleanHtmlText(doc.title),
        link: `https://pubmed.ncbi.nlm.nih.gov/${pmid}/`,
        summary:
          `Journal: ${journal}\n` +
          `Authors: ${authors || 'N/A'}\n` +
          `PubMed ID: ${pmid} (${doc.pubdate || ''})`,
        pubDate: (doc.pubdate || '').slice(0, 11),
        imageUrl: ''
      });
    }
  } catch (err) {
    console.warn('PubMed fallback error:', err.message);
  }
  return items;
}

async function fetchGoogleNewsFallback(queryKeyword) {
  try {
    const query = encodeURIComponent(queryKeyword);
    const newsUrl =
      `https://news.google.com/rss/search?q=${query}&hl=en-IN&gl=IN&ceid=IN:en`;
    const xml = await fetchText(newsUrl);
    if (xml) {
      return parseRssContent(xml, newsUrl);
    }
  } catch (err) {
    console.warn('Google News fallback error:', err.message);
  }
  return [];
}

function parseHtmlContent(html, baseUrl, sourceName) {
  const items = [];
  const seenInPage = new Set();

  const ignorePattern =
    /^(home|about|about us|contact|contact us|login|register|read more|know more|learn more|view|download|click here|english|hindi|skip to|screen reader|sitemap|archives|more|pdf|tenders|privacy|privacy policy|terms|careers|media|faqs|disclaimer)$/i;

  const rowRegex = /<tr[^>]*>([\s\S]*?)<\/tr>/gi;
  let rowMatch;

  while ((rowMatch = rowRegex.exec(html)) !== null && items.length < 30) {
    const rowHtml = rowMatch[1];
    if (/<th[\s>]/i.test(rowHtml)) continue;

    const linkMatch =
      /<a[^>]+href=["']([^"']+)["'][^>]*>([\s\S]*?)<\/a>/i.exec(rowHtml);
    if (!linkMatch) continue;

    const rawHref = linkMatch[1].trim();
    const rowPlainText = cleanHtmlText(rowHtml);
    const anchorText = cleanHtmlText(linkMatch[2]);

    const dateMatch = rowPlainText.match(
      /\b(\d{1,2}[-/.]\d{1,2}[-/.]\d{2,4}|\d{4}[-/.]\d{1,2}[-/.]\d{1,2}|\d{1,2}\s+(?:Jan|Feb|Mar|Apr|May|Jun|Jul|Aug|Sep|Oct|Nov|Dec)[a-z]*[\s,]+\d{4})\b/i
    );

    let title =
      anchorText.length < 22 ||
      ignorePattern.test(anchorText) ||
      /download|view|pdf|size/i.test(anchorText)
        ? rowPlainText
        : anchorText;

    title = title
      .replace(
        /^\d{1,3}[.)]?\s+(?=Advertisement|Notice|Circular|Notification|Recruitment|Vacancy|Tender|Corrigendum|Result|Order)/i,
        ''
      )
      .replace(/\s+/g, ' ')
      .trim();

    if (title.length > 230) {
      title = title.substring(0, 230) + '...';
    }

    const fullUrl = resolveUrl(rawHref, baseUrl);
    if (!fullUrl || seenInPage.has(fullUrl) || title.length < 8) continue;

    seenInPage.add(fullUrl);
    items.push({
      title,
      link: fullUrl,
      summary: 'Table Row Details: ' + rowPlainText,
      pubDate: dateMatch ? dateMatch[1] : '',
      imageUrl: extractImageUrl(rowHtml, baseUrl)
    });
  }

  if (items.length < 5) {
    const anchorRegex =
      /<a[^>]+href=["']([^"']+)["'][^>]*>([\s\S]*?)<\/a>/gi;
    let anchorMatch;

    while ((anchorMatch = anchorRegex.exec(html)) !== null && items.length < 35) {
      const rawHref = anchorMatch[1].trim();
      const text = cleanHtmlText(anchorMatch[2]);

      if (
        !rawHref ||
        rawHref.startsWith('#') ||
        /^javascript:/i.test(rawHref) ||
        /^mailto:/i.test(rawHref) ||
        /^tel:/i.test(rawHref)
      ) {
        continue;
      }

      if (ignorePattern.test(text)) continue;

      const isPdf = /\.pdf(?:\?.*)?$/i.test(rawHref);
      if (!isPdf && (text.length < 20 || text.length > 260)) continue;

      const fullUrl = resolveUrl(rawHref, baseUrl);
      if (!fullUrl || seenInPage.has(fullUrl)) continue;

      seenInPage.add(fullUrl);

      let title = text;
      if (!title || title.length < 8) {
        try {
          title =
            'Official Document / PDF (' +
            decodeURIComponent(rawHref.split('/').pop()) +
            ')';
        } catch {
          title = 'Official Document / PDF';
        }
      }

      items.push({
        title,
        link: fullUrl,
        summary: isPdf
          ? 'Direct PDF notice detected on ' + sourceName
          : 'Extracted from ' + sourceName,
        pubDate: '',
        imageUrl: extractImageUrl(anchorMatch[0], baseUrl)
      });
    }
  }

  return items;
}

function parseRssContent(xmlText, baseUrl) {
  const items = [];
  if (!xmlText) return items;

  const itemRegex = /<item[\s>]([\s\S]*?)<\/item>/gi;
  let match;

  while ((match = itemRegex.exec(xmlText)) !== null && items.length < 25) {
    const block = match[1];
    const title = extractXmlTag(block, 'title');
    const link = extractXmlTag(block, 'link');
    const description =
      extractXmlTag(block, 'description') ||
      extractXmlTag(block, 'content:encoded');
    const pubDate = (
      extractXmlTag(block, 'pubDate') || extractXmlTag(block, 'dc:date')
    ).slice(0, 16);

    if (title && link) {
      items.push({
        title: cleanHtmlText(title),
        link: cleanGoogleAlertUrl(link.trim()),
        summary: cleanHtmlText(description),
        pubDate,
        imageUrl: extractImageUrl(block, baseUrl)
      });
    }
  }

  if (items.length === 0) {
    const entryRegex = /<entry[\s>]([\s\S]*?)<\/entry>/gi;
    let entryMatch;

    while ((entryMatch = entryRegex.exec(xmlText)) !== null && items.length < 25) {
      const block = entryMatch[1];
      const title = extractXmlTag(block, 'title');

      let link = '';
      const hrefMatch = /<link[^>]+href=["']([^"']+)["']/i.exec(block);
      if (hrefMatch) {
        link = hrefMatch[1].replace(/&amp;/g, '&');
      } else {
        link = extractXmlTag(block, 'link');
      }

      const content =
        extractXmlTag(block, 'content') || extractXmlTag(block, 'summary');
      const pubDate = (
        extractXmlTag(block, 'published') || extractXmlTag(block, 'updated')
      ).slice(0, 10);

      if (title && link) {
        items.push({
          title: cleanHtmlText(title),
          link: cleanGoogleAlertUrl(link.trim()),
          summary: cleanHtmlText(content),
          pubDate,
          imageUrl: extractImageUrl(block, baseUrl)
        });
      }
    }
  }

  return items;
}

function extractImageUrl(content, baseUrl) {
  if (!content) return '';

  const text = String(content)
    .replace(/&lt;/gi, '<')
    .replace(/&gt;/gi, '>')
    .replace(/&quot;/gi, '"')
    .replace(/&#39;|&apos;/gi, "'")
    .replace(/&amp;/gi, '&');

  const patterns = [
    /<media:thumbnail\b[^>]*\burl=["']([^"']+)["']/i,
    /<media:content\b[^>]*\burl=["']([^"']+)["']/i,
    /<enclosure\b[^>]*\burl=["']([^"']+)["']/i,
    /<img\b[^>]*\b(?:src|data-src|data-original)=["']([^"']+)["']/i
  ];

  for (const pattern of patterns) {
    const match = pattern.exec(text);
    if (!match || !match[1]) continue;

    const rawUrl = match[1].trim();
    if (/^data:/i.test(rawUrl)) continue;
    if (GENERIC_ICON_PATTERN.test(rawUrl)) continue;

    const resolvedUrl = resolveUrl(rawUrl, baseUrl);
    if (/^https?:\/\//i.test(resolvedUrl) && !GENERIC_ICON_PATTERN.test(resolvedUrl)) {
      return resolvedUrl;
    }
  }

  return '';
}

function extractXmlTag(xml, tag) {
  const escapedTag = tag.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const regex = new RegExp(
    `<${escapedTag}(?:\\s[^>]*)?>([\\s\\S]*?)</${escapedTag}>`,
    'i'
  );
  const match = regex.exec(xml);
  if (!match) return '';

  return match[1].replace(/<!\[CDATA\[([\s\S]*?)\]\]>/gi, '$1').trim();
}

function cleanGoogleAlertUrl(rawUrl) {
  if (!rawUrl) return '';
  const cleaned = rawUrl.replace(/&amp;/g, '&');
  const match = /[?&](?:url|q)=([^&]+)/i.exec(cleaned);

  if (match && match[1]) {
    try {
      return decodeURIComponent(match[1]);
    } catch {
      return cleaned;
    }
  }
  return cleaned;
}

function cleanHtmlText(str) {
  if (!str) return '';

  const decoded = String(str)
    .replace(/&lt;/gi, '<')
    .replace(/&gt;/gi, '>')
    .replace(/&quot;/gi, '"')
    .replace(/&#39;/gi, "'")
    .replace(/&apos;/gi, "'")
    .replace(/&amp;/gi, '&')
    .replace(/&nbsp;/gi, ' ');

  return decoded
    .replace(/<script[\s\S]*?<\/script>/gi, '')
    .replace(/<style[\s\S]*?<\/style>/gi, '')
    .replace(/<[^>]+>/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

function resolveUrl(href, baseUrl) {
  if (!href) return '';
  const value = String(href).trim();

  if (/^https?:\/\//i.test(value)) return value;
  if (value.startsWith('//')) return 'https:' + value;
  if (/^(javascript:|mailto:|tel:|data:)/i.test(value)) return '';

  const base = String(baseUrl || '').trim();
  const originMatch = /^(https?:\/\/[^/]+)/i.exec(base);
  if (!originMatch) return '';

  const origin = originMatch[1];
  if (value.startsWith('/')) {
    return origin + value;
  }

  const basePath = base.replace(/[?#].*$/, '');
  const directory = basePath.substring(0, basePath.lastIndexOf('/') + 1);
  return directory + value;
}

async function processSource(cfg) {
  try {
    const content = await fetchText(cfg.url);
    let extractedItems = [];

    if (/pubmed\.ncbi\.nlm\.nih\.gov/i.test(cfg.url)) {
      extractedItems = parseRssContent(content, cfg.url);
      if (extractedItems.length === 0) {
        extractedItems = await fetchPubMedFallback(cfg.url);
      }
    } else if (
      cfg.parserType === 'RSS' ||
      /alerts\/feeds|\/rss|format=rss|\.xml/i.test(cfg.url)
    ) {
      extractedItems = parseRssContent(content, cfg.url);
      if (
        extractedItems.length === 0 &&
        /google\..*\/alerts\/feeds/i.test(cfg.url)
      ) {
        extractedItems = await fetchGoogleNewsFallback(cfg.sourceName);
      }
    } else if (content) {
      extractedItems = parseHtmlContent(content, cfg.baseUrl, cfg.sourceName);
    }

    return { cfg, extractedItems };
  } catch (err) {
    console.warn(`Error fetching ${cfg.sourceName}: ${err.message}`);
    return { cfg, extractedItems: [] };
  }
}

async function main() {
  const rawSources = readJsonSafe(SOURCES_PATH, []);
  const activeConfigs = rawSources
    .filter((s) => s && s.active && s.url)
    .map((s) => ({
      category: String(s.category || 'Uncategorized').trim(),
      sourceName: String(s.sourceName || 'Portal').trim(),
      parserType: String(s.parserType || 'HTML').trim().toUpperCase(),
      url: String(s.url).trim(),
      baseUrl: String(s.baseUrl || s.url).trim(),
      keywordFilter: String(s.keywordFilter || '').trim()
    }));

  const existingDb = readJsonSafe(DATA_PATH, {
    lastUpdated: '',
    sourceCatalog: [],
    items: []
  });

  const existingItems = Array.isArray(existingDb.items) ? existingDb.items : [];
  const existingKeys = new Set(
    existingItems.map((item) =>
      [item.source, item.title, item.link].join('|').toLowerCase().trim()
    )
  );

  const nowStr = formatIstTimestamp(new Date());
  const newItems = [];

  for (let i = 0; i < activeConfigs.length; i += BATCH_SIZE) {
    const batch = activeConfigs.slice(i, i + BATCH_SIZE);
    const results = await Promise.all(batch.map((cfg) => processSource(cfg)));

    for (const { cfg, extractedItems } of results) {
      let keywordRegex = null;
      if (cfg.keywordFilter) {
        try {
          keywordRegex = new RegExp(cfg.keywordFilter, 'i');
        } catch {
          console.warn(
            `Invalid keyword filter for ${cfg.sourceName}: ${cfg.keywordFilter}`
          );
          continue;
        }
      }

      for (const item of extractedItems) {
        const minLength = cfg.parserType === 'RSS' ? 3 : 8;
        if (!item.title || item.title.length < minLength) continue;

        if (
          keywordRegex &&
          !keywordRegex.test(item.title) &&
          !keywordRegex.test(item.summary || '')
        ) {
          continue;
        }

        const uniqueKey = [cfg.sourceName, item.title, item.link]
          .join('|')
          .toLowerCase()
          .trim();

        if (existingKeys.has(uniqueKey)) continue;
        existingKeys.add(uniqueKey);

        newItems.push({
          id: crypto.randomUUID().slice(0, 8),
          timestamp: nowStr,
          category: cfg.category,
          source: cfg.sourceName,
          title: item.title,
          link: item.link,
          summary:
            item.summary ||
            'Click "Open Official Portal / PDF" to view the full document.',
          pubDate: item.pubDate || nowStr.split(' ')[0],
          imageUrl: item.imageUrl || ''
        });
      }
    }
  }

  const mergedItems = [...newItems, ...existingItems].slice(0, MAX_STORED_ITEMS);
  const sourceCatalog = activeConfigs.map((cfg) => ({
    category: cfg.category,
    source: cfg.sourceName
  }));

  const output = {
    lastUpdated: nowStr + ' IST',
    sourceCatalog,
    items: mergedItems
  };

  fs.mkdirSync(path.dirname(DATA_PATH), { recursive: true });
  fs.writeFileSync(DATA_PATH, JSON.stringify(output, null, 2) + '\n', 'utf8');

  console.log(
    `Done: +${newItems.length} new items (total stored: ${mergedItems.length}).`
  );
}

main();
