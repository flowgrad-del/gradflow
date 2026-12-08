/**
 * Midnight Opportunity Scraper & AI Summarizer
 * Scheduled via GitHub Actions cron: '0 0 * * *'
 * Pulls live hackathons & internships from Devpost and Unstop public APIs,
 * filters for engineering/tech roles, summarizes with Gemini, and writes to Firestore.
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
  source: 'Devpost' | 'Unstop';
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
  'ml', 'machine learning', 'data', 'web', 'full stack', 'backend', 'frontend',
  'cloud', 'devops', 'cyber', 'android', 'ios', 'react', 'node', 'python',
  'java', 'c++', 'algorithm', 'agent', 'llm', 'genai', 'robotics', 'tech'
];

function stripHtml(html: string): string {
  return html
    .replace(/<[^>]*>/g, ' ')
    .replace(/&nbsp;/g, ' ')
    .replace(/&amp;/g, '&')
    .replace(/&rsquo;/g, "'")
    .replace(/\s+/g, ' ')
    .trim();
}

function isTechOpportunity(text: string): boolean {
  const lower = text.toLowerCase();
  return TECH_KEYWORDS.some((kw) => lower.includes(kw));
}

async function fetchJsonWithTimeout(url: string, timeoutMs = 10000): Promise<any> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const res = await fetch(url, {
      signal: controller.signal,
      headers: {
        'User-Agent': 'GradFlow-Opportunity-Radar/1.0',
        Accept: 'application/json'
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

async function fetchDevpostHackathons(): Promise<RawFeedItem[]> {
  try {
    const data = await fetchJsonWithTimeout(
      'https://devpost.com/api/hackathons?status[]=open&per_page=8'
    );
    const list = Array.isArray(data?.hackathons) ? data.hackathons : [];
    return list
      .filter((h: any) => h?.title && h?.url)
      .slice(0, 5)
      .map((h: any) => {
        const themes = Array.isArray(h.themes)
          ? h.themes.map((t: any) => t?.name).filter(Boolean)
          : [];
        const cleanPrize = stripHtml(String(h.prize_amount || 'Prize Pool Available'));
        return {
          source: 'Devpost' as const,
          defaultType: 'Hackathon' as const,
          title: String(h.title).trim(),
          provider: String(h.organization_name || 'Devpost').trim(),
          link: String(h.url).trim(),
          deadlineHint: String(h.submission_period_dates || h.time_left_to_submission || 'Open Now'),
          locationHint: String(h.displayed_location?.location || 'Online'),
          prizeOrStipendHint: cleanPrize || 'Prize Pool',
          skillsHint: themes.length > 0 ? themes : ['AI / ML', 'Full Stack', 'Problem Solving'],
          rawText: `Title: ${h.title}. Organizer: ${h.organization_name || 'Devpost'}. Location: ${h.displayed_location?.location || 'Online'}. Themes: ${themes.join(', ') || 'Software Engineering & AI'}. Dates: ${h.submission_period_dates || ''}. Time left: ${h.time_left_to_submission || ''}. Prize: ${cleanPrize}.`
        };
      });
  } catch (err: any) {
    console.warn('[DEVPOST] Live fetch failed:', err.message);
    return [];
  }
}

async function fetchUnstopOpportunities(
  opportunityType: 'hackathons' | 'internships'
): Promise<RawFeedItem[]> {
  try {
    const url = `https://unstop.com/api/public/opportunity/search-result?opportunity=${opportunityType}&oppstatus=open&per_page=10`;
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

      let rewardHint = 'Certificate & Rewards';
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

      mapped.push({
        source: 'Unstop',
        defaultType: opportunityType === 'hackathons' ? 'Hackathon' : 'Internship',
        title: String(item.title).trim(),
        provider: orgName,
        link: rawUrl,
        deadlineHint: deadlineDate,
        locationHint: locations,
        prizeOrStipendHint: rewardHint,
        skillsHint: skills.length > 0 ? skills : ['DSA', 'Software Development', 'Problem Solving'],
        rawText: `Title: ${item.title}. Organization: ${orgName}. Category: ${opportunityType}. Deadline: ${deadlineDate}. Location: ${locations}. Reward/Stipend: ${rewardHint}. Details: ${detailsText.slice(0, 700)}`
      });

      if (mapped.length >= 4) break;
    }
    return mapped;
  } catch (err: any) {
    console.warn(`[UNSTOP:${opportunityType}] Live fetch failed:`, err.message);
    return [];
  }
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

  // Read firebase config safely from firebase-applet-config.json
  const configPath = path.resolve(process.cwd(), 'firebase-applet-config.json');
  const firebaseConfig = JSON.parse(fs.readFileSync(configPath, 'utf8'));
  const app = initializeApp(firebaseConfig);
  const db = getFirestore(
    app,
    firebaseConfig.firestoreDatabaseId || 'ai-studio-gradflow-2c503e72-6238-4477-8b1a-74fb303db1b4'
  );
  console.log('[FIREBASE] Connected to project:', firebaseConfig.projectId);

  const ai = new GoogleGenAI({ apiKey: GEMINI_API_KEY });

  try {
    console.log('[MIDNIGHT SCRAPER] Fetching live hackathons & internships from Devpost and Unstop...');
    const [devpostItems, unstopHackathons, unstopInternships] = await Promise.all([
      fetchDevpostHackathons(),
      fetchUnstopOpportunities('hackathons'),
      fetchUnstopOpportunities('internships')
    ]);

    const rawFeeds: RawFeedItem[] = [
      ...devpostItems,
      ...unstopHackathons,
      ...unstopInternships
    ];

    console.log(
      `[MIDNIGHT SCRAPER] Collected ${rawFeeds.length} live tech listings ` +
      `(Devpost: ${devpostItems.length}, Unstop Hackathons: ${unstopHackathons.length}, Unstop Internships: ${unstopInternships.length}).`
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
        console.log(`[DUPLICATE] Skipping existing opportunity: "${feed.title}"`);
        continue;
      }

      try {
        const prompt = `You are a campus placement officer assistant for engineering students. Summarize this live opportunity cleanly into JSON.
Preserve the provided exact link and organizer/provider. Keep descriptionSummary concise (under 45 words).
Input:
${feed.rawText}
Link: ${feed.link}
Default Type: ${feed.defaultType}
Default Deadline: ${feed.deadlineHint}
Default Location: ${feed.locationHint}
Default Reward: ${feed.prizeOrStipendHint}

Output JSON matching schema:
{
  "title": string,
  "provider": string,
  "type": "Internship" | "Hackathon" | "Competition" | "Job",
  "deadline": string,
  "location": string,
  "requiredSkills": string[] (3 to 5 concise skills),
  "descriptionSummary": string (under 45 words),
  "stipendOrPrize": string
}`;

        let parsed: Record<string, any> = {};
        try {
          const jsonText = await generateWithRetry(ai, prompt);
          parsed = JSON.parse(jsonText);
        } catch (aiErr: any) {
          console.warn(`[GEMINI FALLBACK] Using structured raw metadata for "${feed.title}":`, aiErr.message);
        }

        const docPayload = {
          title: String(parsed.title || feed.title).slice(0, 195),
          provider: String(parsed.provider || feed.provider).slice(0, 95),
          type: ['Internship', 'Hackathon', 'Competition', 'Job'].includes(parsed.type)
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
          stipendOrPrize: String(parsed.stipendOrPrize || feed.prizeOrStipendHint).slice(0, 95),
          createdAt: serverTimestamp()
        };

        await addDoc(oppsCollection, docPayload);
        existingLinks.add(normalizedLink);
        existingKeys.add(normalizedKey);
        newCount++;
        console.log(`[SUCCESS] Saved: "${docPayload.title}" (${docPayload.provider})`);
      } catch (err: any) {
        console.error(`[ERROR] Failed writing "${feed.title}":`, err.message || err);
      }
    }

    console.log(`[MIDNIGHT SCRAPER] Completed. Added ${newCount} new opportunities to Firestore.`);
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
