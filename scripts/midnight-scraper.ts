/**
 * Midnight Opportunity Scraper & AI Summarizer
 * Scheduled via GitHub Actions cron: '0 0 * * *'
 * Pulls diverse live opportunities across multiple platforms:
 *   - Hackathons: Devpost, Devfolio, HackerEarth, Unstop (capped)
 *   - Internships: SimplifyJobs Tech Internships, Remotive, Unstop (capped)
 *   - Competitions: Codeforces, CodeChef, Unstop (capped)
 * Deduplicates against Firestore, summarizes with Gemini, and writes to Firestore.
 */

import 'dotenv/config';
import { GoogleGenAI } from '@google/genai';
import { initializeApp } from 'firebase/app';
import {
  getFirestore,
  collection,
  addDoc,
  getDocs,
  serverTimestamp,
  terminate
} from 'firebase/firestore';
import fs from 'fs';
import path from 'path';

interface RawFeedItem {
  source: string;
  defaultType: 'Hackathon' | 'Internship' | 'Competition';
  title: string;
  provider: string;
  link: string;
  deadlineHint: string;
  locationHint: string;
  prizeOrStipendHint: string;
  skillsHint: string[];
  rawText: string;
}

const TECH_KEYWORDS = [
  'software', 'developer', 'engineer', 'coding', 'code', 'hackathon', 'ai',
  'ml', 'machine learning', 'data', 'web', 'full stack', 'fullstack', 'backend',
  'frontend', 'cloud', 'devops', 'cyber', 'android', 'ios', 'react', 'node',
  'python', 'java', 'c++', 'algorithm', 'agent', 'llm', 'genai', 'robotics',
  'tech', 'security', 'embedded', 'systems', 'product'
];

function stripHtml(html: string): string {
  return html
    .replace(/<[^>]*>/g, ' ')
    .replace(/&nbsp;/g, ' ')
    .replace(/&amp;/g, '&')
    .replace(/&rsquo;/g, "'")
    .replace(/&#39;/g, "'")
    .replace(/&quot;/g, '"')
    .replace(/\s+/g, ' ')
    .trim();
}

function isTechOpportunity(text: string): boolean {
  const lower = text.toLowerCase();
  return TECH_KEYWORDS.some((kw) => lower.includes(kw));
}

async function fetchJsonWithTimeout(
  url: string,
  options: RequestInit = {},
  timeoutMs = 12000
): Promise<any> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const res = await fetch(url, {
      ...options,
      signal: controller.signal,
      headers: {
        'User-Agent': 'GradFlow-Opportunity-Radar/2.0',
        Accept: 'application/json',
        ...(options.headers || {})
      }
    });
    if (!res.ok) {
      throw new Error(`HTTP ${res.status} from ${url}`);
    }
    return await res.json();
  } finally {
    clearTimeout(timer);
  }
}

// 1. HACKATHONS: Devpost
async function fetchDevpostHackathons(limit = 6): Promise<RawFeedItem[]> {
  try {
    const data = await fetchJsonWithTimeout(
      'https://devpost.com/api/hackathons?status[]=open&per_page=15'
    );
    const list = Array.isArray(data?.hackathons) ? data.hackathons : [];
    return list
      .filter((h: any) => h?.title && h?.url)
      .slice(0, limit)
      .map((h: any) => {
        const themes = Array.isArray(h.themes)
          ? h.themes.map((t: any) => t?.name).filter(Boolean)
          : [];
        const rawPrize = stripHtml(String(h.prize_amount || '')).trim();
        const cleanPrize = /\d/.test(rawPrize) ? rawPrize.replace(/\$\s*/g, 'USD ').trim() : '';
        return {
          source: 'Devpost',
          defaultType: 'Hackathon' as const,
          title: String(h.title).trim(),
          provider: `${String(h.organization_name || 'Devpost').trim()} (via Devpost)`,
          link: String(h.url).trim(),
          deadlineHint: String(h.submission_period_dates || h.time_left_to_submission || 'Open Now'),
          locationHint: String(h.displayed_location?.location || 'Online'),
          prizeOrStipendHint: cleanPrize,
          skillsHint: themes.length > 0 ? themes.slice(0, 5) : ['AI / ML', 'Full Stack', 'Problem Solving'],
          rawText: `Source: Devpost. Title: ${h.title}. Organizer: ${h.organization_name || 'Devpost'}. Location: ${h.displayed_location?.location || 'Online'}. Themes: ${themes.join(', ') || 'Software Engineering & AI'}. Dates: ${h.submission_period_dates || ''}. Time left: ${h.time_left_to_submission || ''}. Prize: ${cleanPrize || 'Not specified'}.`
        };
      });
  } catch (err: any) {
    console.warn('[DEVPOST] Fetch warning:', err.message);
    return [];
  }
}

// 2. HACKATHONS: Devfolio (India & Global Student Hackathons)
async function fetchDevfolioHackathons(limit = 6): Promise<RawFeedItem[]> {
  try {
    const data = await fetchJsonWithTimeout('https://api.devfolio.co/api/search/hackathons', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ type: 'application_open', from: 0, size: 15 })
    });
    const hits = Array.isArray(data?.hits?.hits) ? data.hits.hits : [];
    const results: RawFeedItem[] = [];

    for (const hit of hits) {
      const h = hit?._source;
      if (!h?.name || !h?.slug) continue;

      const subdomain = h.hackathon_setting?.subdomain || h.slug;
      const link = `https://${subdomain}.devfolio.co/`;
      const regEnd = h.hackathon_setting?.reg_ends_at || h.ends_at || h.starts_at;
      const deadline = regEnd ? String(regEnd).split('T')[0] : 'Open Now';
      const location = h.is_online
        ? 'Online / Remote'
        : [h.city, h.state, h.country].filter(Boolean).join(', ') || 'India (In-Person)';
      const themes = Array.isArray(h.themes) ? h.themes.map((t: any) => t?.name || t).filter(Boolean) : [];
      const rawDevfolioPrize = Array.isArray(h.prizes) && h.prizes.length > 0
        ? stripHtml(String(h.prizes[0]?.desc || ''))
        : '';
      const prizeText = /(?:INR|Rs\.?|₹|\$|USD|EUR|GBP|Lakh|Crore|\d{1,3}(?:,\d{2,3})+)/i.test(rawDevfolioPrize)
        ? rawDevfolioPrize.replace(/\$\s*/g, 'USD ').trim()
        : '';
      const desc = stripHtml(String(h.tagline || h.desc || 'Student developer hackathon on Devfolio.')).slice(0, 500);

      results.push({
        source: 'Devfolio',
        defaultType: 'Hackathon',
        title: String(h.name).trim(),
        provider: 'Devfolio',
        link,
        deadlineHint: deadline,
        locationHint: location,
        prizeOrStipendHint: prizeText,
        skillsHint: themes.length > 0 ? themes.slice(0, 5) : ['Web3 / AI', 'Full Stack', 'Product Design'],
        rawText: `Source: Devfolio. Hackathon: ${h.name}. Tagline: ${h.tagline || ''}. Location: ${location}. Deadline: ${deadline}. Description: ${desc}`
      });

      if (results.length >= limit) break;
    }
    return results;
  } catch (err: any) {
    console.warn('[DEVFOLIO] Fetch warning:', err.message);
    return [];
  }
}

// 3. HACKATHONS & COMPETITIONS: HackerEarth
async function fetchHackerEarthEvents(limit = 5): Promise<RawFeedItem[]> {
  try {
    const data = await fetchJsonWithTimeout('https://www.hackerearth.com/chrome-extension/events/');
    const list = Array.isArray(data?.response) ? data.response : [];
    return list
      .filter((e: any) => e?.title && e?.url && (e?.status === 'ONGOING' || e?.status === 'UPCOMING'))
      .slice(0, limit)
      .map((e: any) => {
        const cleanDesc = stripHtml(String(e.description || '')).slice(0, 500);
        const challengeType = String(e.challenge_type || '').toLowerCase();
        const isHack = challengeType.includes('hack') || String(e.url).includes('/hackathon/');
        const endStr = e.end_utc_tz ? String(e.end_utc_tz).split(' ')[0] : String(e.end_date || 'Open Now');
        return {
          source: 'HackerEarth',
          defaultType: isHack ? ('Hackathon' as const) : ('Competition' as const),
          title: String(e.title).trim(),
          provider: 'HackerEarth Challenges',
          link: String(e.url).trim(),
          deadlineHint: endStr,
          locationHint: 'Online (Global)',
          prizeOrStipendHint: '',
          skillsHint: ['Algorithms', 'System Design', 'AI / Coding'],
          rawText: `Source: HackerEarth. Title: ${e.title}. Status: ${e.status}. End Date: ${endStr}. Details: ${cleanDesc}`
        };
      });
  } catch (err: any) {
    console.warn('[HACKEREARTH] Fetch warning:', err.message);
    return [];
  }
}

// 4. INTERNSHIPS: SimplifyJobs Curated Engineering Internships (direct company career links)
async function fetchSimplifyInternships(limit = 6): Promise<RawFeedItem[]> {
  try {
    const list = await fetchJsonWithTimeout(
      'https://raw.githubusercontent.com/SimplifyJobs/Summer2027-Internships/dev/.github/scripts/listings.json',
      {},
      15000
    );
    if (!Array.isArray(list)) return [];

    const active = list
      .filter((x: any) => x?.active && x?.is_visible && x?.title && x?.company_name && x?.url)
      .sort((a: any, b: any) => (b.date_updated || 0) - (a.date_updated || 0));

    // Prefer India / Remote postings first, then mix in top tech engineering internships
    const preferred = active.filter((x: any) =>
      Array.isArray(x.locations) &&
      x.locations.some((l: string) => /india|bangalore|bengaluru|remote/i.test(l))
    );
    const others = active.filter((x: any) => !preferred.includes(x));
    const combined = [...preferred.slice(0, Math.ceil(limit / 2)), ...others].slice(0, limit);

    return combined.map((x: any) => {
      const locs = Array.isArray(x.locations) && x.locations.length > 0
        ? x.locations.slice(0, 2).join(', ')
        : 'Remote / Hybrid';
      const category = String(x.category || 'Software Engineering');
      const terms = Array.isArray(x.terms) ? x.terms.join(', ') : '2027 Internship';
      return {
        source: 'Company Career Portal',
        defaultType: 'Internship' as const,
        title: `${x.company_name} — ${x.title}`,
        provider: String(x.company_name).trim(),
        link: String(x.url).trim(),
        deadlineHint: terms,
        locationHint: locs,
        prizeOrStipendHint: '',
        skillsHint: [category, 'DSA', 'Python / Java / TypeScript'],
        rawText: `Company: ${x.company_name}. Role: ${x.title}. Category: ${category}. Terms: ${terms}. Locations: ${locs}. Direct career application link.`
      };
    });
  } catch (err: any) {
    console.warn('[SIMPLIFY_INTERNSHIPS] Fetch warning:', err.message);
    return [];
  }
}

// 5. INTERNSHIPS: Remotive Software Dev Internships / Entry Roles
async function fetchRemotiveInternships(limit = 4): Promise<RawFeedItem[]> {
  try {
    const data = await fetchJsonWithTimeout(
      'https://remotive.com/api/remote-jobs?category=software-dev&limit=25'
    );
    const jobs = Array.isArray(data?.jobs) ? data.jobs : [];
    const techJobs = jobs
      .filter((j: any) => j?.title && j?.url && isTechOpportunity(j.title))
      .slice(0, limit);

    return techJobs.map((j: any) => {
      const tags = Array.isArray(j.tags) && j.tags.length > 0 ? j.tags.slice(0, 5) : ['Software Engineering', 'Remote'];
      const cleanDesc = stripHtml(String(j.description || '')).slice(0, 450);
      return {
        source: 'Remotive',
        defaultType: 'Internship' as const,
        title: String(j.title).trim(),
        provider: `${String(j.company_name || 'Tech Company').trim()} (via Remotive)`,
        link: String(j.url).trim(),
        deadlineHint: 'Rolling Applications',
        locationHint: String(j.candidate_required_location || 'Remote (Worldwide)'),
        prizeOrStipendHint: j.salary && /\d/.test(String(j.salary)) ? String(j.salary).replace(/\$\s*/g, 'USD ').trim() : '',
        skillsHint: tags,
        rawText: `Source: Remotive. Role: ${j.title}. Company: ${j.company_name}. Location: ${j.candidate_required_location || 'Remote'}. Salary: ${j.salary || 'Competitive'}. Description: ${cleanDesc}`
      };
    });
  } catch (err: any) {
    console.warn('[REMOTIVE] Fetch warning:', err.message);
    return [];
  }
}

// 6. COMPETITIONS: Codeforces Upcoming Contests
async function fetchCodeforcesContests(limit = 4): Promise<RawFeedItem[]> {
  try {
    const data = await fetchJsonWithTimeout('https://codeforces.com/api/contest.list?gym=false');
    const list = Array.isArray(data?.result) ? data.result : [];
    const upcoming = list
      .filter((c: any) => c?.phase === 'BEFORE' && c?.name && c?.id)
      .sort((a: any, b: any) => (a.startTimeSeconds || 0) - (b.startTimeSeconds || 0))
      .slice(0, limit);

    return upcoming.map((c: any) => {
      const startDate = c.startTimeSeconds
        ? new Date(c.startTimeSeconds * 1000).toISOString().split('T')[0]
        : 'Upcoming';
      const hours = Math.round(((c.durationSeconds || 7200) / 3600) * 10) / 10;
      return {
        source: 'Codeforces',
        defaultType: 'Competition' as const,
        title: String(c.name).trim(),
        provider: 'Codeforces',
        link: `https://codeforces.com/contests/${c.id}`,
        deadlineHint: startDate,
        locationHint: 'Online (Global)',
        prizeOrStipendHint: '',
        skillsHint: ['Competitive Programming', 'DSA', 'Algorithms', 'C++ / Python'],
        rawText: `Source: Codeforces. Contest: ${c.name}. Format: ${c.type || 'CF'}. Date: ${startDate}. Duration: ${hours} hours. Competitive algorithmic programming contest.`
      };
    });
  } catch (err: any) {
    console.warn('[CODEFORCES] Fetch warning:', err.message);
    return [];
  }
}

// 7. COMPETITIONS: CodeChef Upcoming Contests
async function fetchCodeChefContests(limit = 3): Promise<RawFeedItem[]> {
  try {
    const data = await fetchJsonWithTimeout('https://www.codechef.com/api/list/contests/all');
    const list = Array.isArray(data?.future_contests) ? data.future_contests : [];
    return list
      .filter((c: any) => c?.contest_name && c?.contest_code)
      .slice(0, limit)
      .map((c: any) => {
        const startDate = c.contest_start_date_iso
          ? String(c.contest_start_date_iso).split('T')[0]
          : String(c.contest_start_date || 'Upcoming');
        return {
          source: 'CodeChef',
          defaultType: 'Competition' as const,
          title: `CodeChef ${c.contest_name}`,
          provider: 'CodeChef',
          link: `https://www.codechef.com/${c.contest_code}`,
          deadlineHint: startDate,
          locationHint: 'Online (Global)',
          prizeOrStipendHint: '',
          skillsHint: ['Competitive Programming', 'Data Structures', 'Algorithms'],
          rawText: `Source: CodeChef. Contest: ${c.contest_name} (${c.contest_code}). Start Date: ${startDate}. Duration: ${c.contest_duration || 120} minutes.`
        };
      });
  } catch (err: any) {
    console.warn('[CODECHEF] Fetch warning:', err.message);
    return [];
  }
}

// 8. UNSTOP (strictly capped per category so Unstop does not dominate the feed)
async function fetchUnstopOpportunities(
  opportunityType: 'hackathons' | 'internships' | 'competitions',
  limit = 3
): Promise<RawFeedItem[]> {
  try {
    const url = `https://unstop.com/api/public/opportunity/search-result?opportunity=${opportunityType}&oppstatus=open&per_page=12`;
    const json = await fetchJsonWithTimeout(url);
    const list = Array.isArray(json?.data?.data) ? json.data.data : [];

    const mapped: RawFeedItem[] = [];
    for (const item of list) {
      if (!item?.title || !item?.public_url) continue;
      const detailsText = stripHtml(String(item.details || ''));
      const combined = `${item.title} ${detailsText}`;
      if (!isTechOpportunity(combined)) continue;

      const orgName = String(item.organisation?.name || 'Unstop Partner').trim();
      const rawUrl = String(item.public_url).startsWith('http')
        ? String(item.public_url)
        : `https://unstop.com/${String(item.public_url).replace(/^\/+/, '')}`;
      const deadlineDate = item.end_date
        ? String(item.end_date).split('T')[0]
        : new Date(Date.now() + 21 * 86400000).toISOString().split('T')[0];

      const locations = Array.isArray(item.jobDetail?.locations) && item.jobDetail.locations.length > 0
        ? item.jobDetail.locations.join(', ')
        : Array.isArray(item.locations) && item.locations.length > 0
        ? item.locations.join(', ')
        : item.region === 'online'
        ? 'Online / Remote'
        : 'India';

      let rewardHint = '';
      if (item.jobDetail?.min_salary || item.jobDetail?.max_salary) {
        const min = item.jobDetail.min_salary;
        const max = item.jobDetail.max_salary;
        const payIn = item.jobDetail.pay_in ? ` / ${item.jobDetail.pay_in}` : '';
        rewardHint = min && max && min !== max ? `INR ${min}-${max}${payIn}` : `INR ${max || min}${payIn}`;
      } else if (Array.isArray(item.prizes) && item.prizes.length > 0) {
        const totalCash = item.prizes.reduce((sum: number, p: any) => sum + (Number(p?.cash) || 0), 0);
        if (totalCash > 0) rewardHint = `INR ${totalCash.toLocaleString('en-IN')} Prize Pool`;
      }

      const skills = Array.isArray(item.required_skills)
        ? item.required_skills.map((s: any) => s?.skill_name || s).filter(Boolean).slice(0, 5)
        : [];

      const mappedType =
        opportunityType === 'hackathons'
          ? 'Hackathon'
          : opportunityType === 'internships'
          ? 'Internship'
          : 'Competition';

      mapped.push({
        source: 'Unstop',
        defaultType: mappedType,
        title: String(item.title).trim(),
        provider: `${orgName} (via Unstop)`,
        link: rawUrl,
        deadlineHint: deadlineDate,
        locationHint: locations,
        prizeOrStipendHint: rewardHint,
        skillsHint: skills.length > 0 ? skills : ['DSA', 'Software Development', 'Problem Solving'],
        rawText: `Source: Unstop. Title: ${item.title}. Organization: ${orgName}. Category: ${opportunityType}. Deadline: ${deadlineDate}. Location: ${locations}. Reward/Stipend: ${rewardHint}. Details: ${detailsText.slice(0, 600)}`
      });

      if (mapped.length >= limit) break;
    }
    return mapped;
  } catch (err: any) {
    console.warn(`[UNSTOP:${opportunityType}] Fetch warning:`, err.message);
    return [];
  }
}

// Round-robin interleave buckets so the feed mixes platforms evenly
function interleaveBuckets(buckets: RawFeedItem[][]): RawFeedItem[] {
  const result: RawFeedItem[] = [];
  const maxLen = Math.max(0, ...buckets.map((b) => b.length));
  for (let i = 0; i < maxLen; i++) {
    for (const bucket of buckets) {
      if (i < bucket.length) {
        result.push(bucket[i]);
      }
    }
  }
  return result;
}

async function generateWithRetry(ai: GoogleGenAI, prompt: string, maxRetries = 3): Promise<string> {
  const modelsToTry = ['gemini-3.5-flash-lite', 'gemini-2.5-flash-lite'];
  for (let attempt = 0; attempt < maxRetries; attempt++) {
    const model = modelsToTry[Math.min(attempt, modelsToTry.length - 1)];
    try {
      const response = await ai.models.generateContent({
        model,
        contents: prompt,
        config: { responseMimeType: 'application/json' }
      });
      return response.text || '{}';
    } catch (err: any) {
      const status = err?.status || err?.code;
      const isTransient = status === 503 || status === 429;
      if (isTransient && attempt < maxRetries - 1) {
        const waitMs = 1500 * Math.pow(2, attempt);
        console.warn(`[GEMINI] Transient ${status} on ${model}; retrying in ${waitMs}ms...`);
        await new Promise((r) => setTimeout(r, waitMs));
        continue;
      }
      throw err;
    }
  }
  return '{}';
}

async function runScraper() {
  const GEMINI_API_KEY = process.env.GEMINI_API_KEY;
  if (!GEMINI_API_KEY) {
    console.error('[ERROR] GEMINI_API_KEY environment variable is not set. Add it in GitHub Repository Secrets.');
    process.exit(1);
  }

  const configPath = path.resolve(process.cwd(), 'firebase-applet-config.json');
  const localConfig = fs.existsSync(configPath)
    ? JSON.parse(fs.readFileSync(configPath, 'utf8'))
    : {};

  const firebaseApiKey = process.env.FIREBASE_API_KEY || process.env.VITE_FIREBASE_API_KEY || localConfig.apiKey;
  if (!firebaseApiKey) {
    console.error('[ERROR] FIREBASE_API_KEY environment variable is not set (and firebase-applet-config.json is absent). Add FIREBASE_API_KEY in GitHub Repository Secrets.');
    process.exit(1);
  }

  const firebaseConfig = {
    projectId: process.env.VITE_FIREBASE_PROJECT_ID || localConfig.projectId || 'gen-lang-client-0474675778',
    appId: process.env.VITE_FIREBASE_APP_ID || localConfig.appId || '1:884925292822:web:8537cb67dd3348b722f037',
    apiKey: firebaseApiKey,
    authDomain: process.env.VITE_FIREBASE_AUTH_DOMAIN || localConfig.authDomain || 'gen-lang-client-0474675778.firebaseapp.com',
    firestoreDatabaseId:
      process.env.VITE_FIREBASE_FIRESTORE_DATABASE_ID ||
      localConfig.firestoreDatabaseId ||
      'ai-studio-gradflow-2c503e72-6238-4477-8b1a-74fb303db1b4',
    storageBucket:
      process.env.VITE_FIREBASE_STORAGE_BUCKET || localConfig.storageBucket || 'gen-lang-client-0474675778.firebasestorage.app',
    messagingSenderId:
      process.env.VITE_FIREBASE_MESSAGING_SENDER_ID || localConfig.messagingSenderId || '884925292822',
  };

  const app = initializeApp(firebaseConfig);
  const db = getFirestore(app, firebaseConfig.firestoreDatabaseId);
  console.log('[FIREBASE] Connected to project:', firebaseConfig.projectId);

  const ai = new GoogleGenAI({ apiKey: GEMINI_API_KEY });

  try {
    console.log('[MIDNIGHT SCRAPER] Fetching diverse hackathons, internships & competitions across 7+ platforms...');
    const [
      devpostHackathons,
      devfolioHackathons,
      hackerEarthEvents,
      simplifyInternships,
      remotiveInternships,
      codeforcesContests,
      codeChefContests,
      unstopHackathons,
      unstopInternships,
      unstopCompetitions
    ] = await Promise.all([
      fetchDevpostHackathons(6),
      fetchDevfolioHackathons(6),
      fetchHackerEarthEvents(5),
      fetchSimplifyInternships(6),
      fetchRemotiveInternships(4),
      fetchCodeforcesContests(4),
      fetchCodeChefContests(3),
      fetchUnstopOpportunities('hackathons', 3),
      fetchUnstopOpportunities('internships', 3),
      fetchUnstopOpportunities('competitions', 3)
    ]);

    const rawFeeds = interleaveBuckets([
      devpostHackathons,
      devfolioHackathons,
      simplifyInternships,
      hackerEarthEvents,
      codeforcesContests,
      remotiveInternships,
      codeChefContests,
      unstopHackathons,
      unstopInternships,
      unstopCompetitions
    ]);

    console.log(
      `[MIDNIGHT SCRAPER] Collected ${rawFeeds.length} diverse listings — ` +
      `Devpost:${devpostHackathons.length}, Devfolio:${devfolioHackathons.length}, ` +
      `HackerEarth:${hackerEarthEvents.length}, Simplify:${simplifyInternships.length}, ` +
      `Remotive:${remotiveInternships.length}, Codeforces:${codeforcesContests.length}, ` +
      `CodeChef:${codeChefContests.length}, Unstop:${unstopHackathons.length + unstopInternships.length + unstopCompetitions.length}`
    );

    if (rawFeeds.length === 0) {
      console.warn('[MIDNIGHT SCRAPER] No external listings fetched in this run.');
      return;
    }

    const oppsCollection = collection(db, 'opportunities');
    const existingSnap = await getDocs(oppsCollection);
    const existingLinks = new Set<string>();
    const existingKeys = new Set<string>();

    existingSnap.docs.forEach((d) => {
      const data = d.data();
      if (data.link) existingLinks.add(String(data.link).toLowerCase().trim());
      if (data.title && data.provider) {
        existingKeys.add(`${String(data.title).toLowerCase().trim()}::${String(data.provider).toLowerCase().trim()}`);
      }
    });

    let newCount = 0;

    for (const feed of rawFeeds) {
      const normalizedLink = feed.link.toLowerCase().trim();
      const normalizedKey = `${feed.title.toLowerCase().trim()}::${feed.provider.toLowerCase().trim()}`;

      if (existingLinks.has(normalizedLink) || existingKeys.has(normalizedKey)) {
        continue;
      }

      try {
        const prompt = `You are a campus placement officer assistant for engineering students. Summarize this live opportunity cleanly into JSON.
Preserve the provided exact organizer/provider and category. Keep descriptionSummary crisp and useful (under 40 words).
Input:
${feed.rawText}
Link: ${feed.link}
Default Type: ${feed.defaultType}
Default Provider: ${feed.provider}
Default Deadline: ${feed.deadlineHint}
Default Location: ${feed.locationHint}
Default Reward: ${feed.prizeOrStipendHint}

Output JSON matching schema:
{
  "title": string,
  "provider": string,
  "type": "Internship" | "Hackathon" | "Competition",
  "deadline": string,
  "location": string,
  "requiredSkills": string[] (3 to 5 concise technical skills),
  "descriptionSummary": string (under 40 words),
  "stipendOrPrize": string (ONLY include an exact numeric monetary prize or stipend if explicitly stated, without '$', e.g. 'INR 50,000' or 'USD 3,000'; otherwise return "")
}`;

        let parsed: Record<string, any> = {};
        try {
          const jsonText = await generateWithRetry(ai, prompt);
          parsed = JSON.parse(jsonText);
        } catch (aiErr: any) {
          console.warn(`[GEMINI FALLBACK] Using structured raw metadata for "${feed.title}":`, aiErr.message);
        }

        const rawReward = String(parsed.stipendOrPrize || feed.prizeOrStipendHint || '').trim();
        const hasNumericMoney =
          /(?:INR|Rs\.?|₹|\$|USD|EUR|€|GBP|£)\s*\d|\d[\d,.]*\s*(?:INR|Rs\.?|₹|USD|EUR|GBP|LPA|Lakhs?|Crores?|[kKlL]\b|\/\s*(?:mo|month|wk|week|yr|year))|\d{1,3}(?:,\d{2,3})+/i.test(
            rawReward
          ) && /\d/.test(rawReward.replace(/\b20[2-3]\d\b/g, ''));
        const cleanReward = hasNumericMoney
          ? rawReward.replace(/\$\s*/g, 'USD ').replace(/\s+/g, ' ').trim().slice(0, 95)
          : '';

        const docPayload = {
          title: String(parsed.title || feed.title).slice(0, 195),
          provider: String(parsed.provider || feed.provider).slice(0, 95),
          type: ['Internship', 'Hackathon', 'Competition'].includes(parsed.type)
            ? parsed.type
            : feed.defaultType,
          link: feed.link.slice(0, 495),
          deadline: String(parsed.deadline || feed.deadlineHint).slice(0, 95),
          location: String(parsed.location || feed.locationHint).slice(0, 95),
          requiredSkills: Array.isArray(parsed.requiredSkills) && parsed.requiredSkills.length > 0
            ? parsed.requiredSkills.slice(0, 6).map(String)
            : feed.skillsHint,
          descriptionSummary: String(
            parsed.descriptionSummary || stripHtml(feed.rawText).slice(0, 220)
          ).slice(0, 1900),
          stipendOrPrize: cleanReward,
          createdAt: serverTimestamp()
        };

        await addDoc(oppsCollection, docPayload);
        existingLinks.add(normalizedLink);
        existingKeys.add(normalizedKey);
        newCount++;
        console.log(`[SUCCESS][${docPayload.type}] "${docPayload.title}" (${docPayload.provider})`);
      } catch (err: any) {
        console.error(`[ERROR] Failed writing "${feed.title}":`, err.message || err);
      }
    }

    console.log(`[MIDNIGHT SCRAPER] Batch completed. Added ${newCount} new diverse opportunities to Firestore.`);
  } finally {
    await terminate(db);
  }
}

runScraper()
  .then(() => process.exit(0))
  .catch((err) => {
    console.error('[FATAL ERROR]', err);
    process.exit(1);
  });
