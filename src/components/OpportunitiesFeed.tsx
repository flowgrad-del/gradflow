import React from 'react';
import { 
  ExternalLink, 
  Sparkles, 
  Calendar, 
  MapPin
} from 'lucide-react';
import { Opportunity } from '../types';
import { MovingParticlesBackground } from './MovingParticlesBackground';

interface OpportunitiesFeedProps {
  opportunities: Opportunity[];
  onTriggerScrape: () => void;
  isScraping: boolean;
  openScraperModal: () => void;
}

function normalizeTypeLabel(rawType?: string): 'Internship' | 'Hackathon' | 'Competition' | 'Job' {
  const lower = String(rawType || '').toLowerCase();
  if (lower.includes('intern')) return 'Internship';
  if (lower.includes('hack')) return 'Hackathon';
  if (lower.includes('comp') || lower.includes('contest') || lower.includes('challenge')) return 'Competition';
  return 'Job';
}

function getKnownMoneyValue(raw?: string): string | null {
  if (!raw) return null;
  const text = raw.trim();
  if (!text) return null;

  const hasMoneyAmount =
    /(?:INR|Rs\.?|₹|\$|USD|EUR|€|GBP|£)\s*\d|\d[\d,.]*\s*(?:INR|Rs\.?|₹|USD|EUR|GBP|LPA|Lakhs?|Crores?|[kKlL]\b|\/\s*(?:mo|month|wk|week|yr|year))|\d{1,3}(?:,\d{2,3})+/i.test(
      text
    );
  if (!hasMoneyAmount) return null;

  const withoutYears = text.replace(/\b20[2-3]\d\b/g, '').trim();
  if (!/\d/.test(withoutYears)) return null;

  return text.replace(/\$\s*/g, 'USD ').replace(/\s+/g, ' ').trim();
}

export const OpportunitiesFeed: React.FC<OpportunitiesFeedProps> = ({
  opportunities
}) => {
  return (
    <div className="max-w-7xl mx-auto py-6 px-4 sm:px-6 lg:px-8 space-y-8">
      {/* Header Banner - Sleek Onyx Black with Glowing Orange Accent */}
      <div className="bg-[#111111] rounded-3xl p-6 sm:p-8 text-white border-2 border-black shadow-xl relative overflow-hidden">
        {/* Simple moving particles animation (crisp, zero-glow) */}
        <MovingParticlesBackground variant="card" particleCount={55} />

        <div className="relative z-10 flex flex-col md:flex-row md:items-center justify-between gap-6">
          <div className="space-y-2 max-w-2xl">
            <div className="inline-flex items-center space-x-1.5 px-3 py-1 rounded-full bg-[#1F1F24] text-[#FF5722] text-xs font-bold border border-[#333338]">
              <Sparkles className="w-3.5 h-3.5 text-[#FF5722]" />
              <span>Midnight Opportunity Radar</span>
            </div>
            <h1 className="text-2xl sm:text-3xl font-black tracking-tight font-sans">
              Internships, Hackathons & Competitions
            </h1>
            <p className="text-xs sm:text-sm text-slate-300">
              Synchronized by automated cron from Unstop, Devpost, and leading tech portals, summarized with Gemini AI.
            </p>
          </div>
        </div>
      </div>

      {/* Opportunities Card Grid */}
      <div className="grid grid-cols-1 md:grid-cols-2 gap-4 sm:gap-6 w-full box-border">
        {opportunities.map((opp, idx) => {
          const singleWordType = normalizeTypeLabel(opp.type);
          const knownMoney = getKnownMoneyValue(opp.stipendOrPrize);
          const typeBadgeColor = 
            singleWordType === 'Internship' ? 'bg-[#FFF3E0] text-[#E64A19] border-[#FF5722]' :
            singleWordType === 'Hackathon' ? 'bg-purple-50 text-purple-700 border-purple-300' :
            'bg-amber-50 text-amber-700 border-amber-300';

          return (
            <div
              key={`${opp.id || opp.title}-${idx}`}
              className="bg-white rounded-3xl border-2 border-[#111111] p-4 sm:p-6 shadow-[3px_3px_0px_0px_#111111] sm:shadow-[4px_4px_0px_0px_#111111] hover:translate-y-[-2px] transition-all flex flex-col justify-between space-y-4 w-full box-border"
            >
              <div className="space-y-3">
                {/* Header: Title, Provider, Type */}
                <div className="flex flex-col sm:flex-row sm:items-start justify-between gap-2.5">
                  <div className="min-w-0">
                    <span className={`inline-block text-[10px] font-black uppercase tracking-wider px-2.5 py-1 rounded-md border-2 ${typeBadgeColor}`}>
                      {singleWordType}
                    </span>
                    <h3 className="text-base sm:text-lg font-black text-[#111111] mt-2 font-sans leading-snug">
                      {opp.title}
                    </h3>
                    <div className="text-xs font-bold text-[#FF5722] mt-0.5 truncate">
                      {opp.provider}
                    </div>
                  </div>

                  {knownMoney && (
                    <div className="self-start sm:self-auto shrink-0">
                      <span className="inline-flex items-center px-2.5 py-1.5 rounded-lg bg-[#111111] text-emerald-400 text-[11px] sm:text-xs font-mono font-bold border border-black shadow-xs">
                        <span className="truncate">{knownMoney}</span>
                      </span>
                    </div>
                  )}
                </div>

                {/* AI Summary Block */}
                <div className="bg-slate-50 rounded-2xl p-3.5 border-2 border-slate-200 text-xs text-slate-700 leading-relaxed">
                  <div className="text-[10px] uppercase font-black text-slate-500 tracking-wider mb-1 flex items-center">
                    <Sparkles className="w-3 h-3 mr-1 text-[#FF5722]" />
                    Gemini AI Structured Summary
                  </div>
                  {opp.descriptionSummary}
                </div>

                {/* Required Skills Chips */}
                <div className="space-y-1">
                  <div className="text-[10px] uppercase font-bold text-slate-500 tracking-wider">Required Skills</div>
                  <div className="flex flex-wrap gap-1.5">
                    {(opp.requiredSkills || []).map((skill, sIdx) => (
                      <span
                        key={`${skill}-${sIdx}`}
                        className="text-[11px] px-2.5 py-1 rounded-lg bg-slate-100 text-slate-800 font-semibold border border-slate-200"
                      >
                        {skill}
                      </span>
                    ))}
                  </div>
                </div>
              </div>

              {/* Bottom Meta & Apply Link */}
              <div className="pt-3 border-t-2 border-slate-100 flex flex-col sm:flex-row sm:items-center justify-between gap-3 text-xs">
                <div className="flex flex-wrap items-center gap-2 sm:gap-3 text-slate-600 text-[11px] font-medium">
                  <span className="flex items-center">
                    <Calendar className="w-3.5 h-3.5 mr-1 text-[#FF5722] shrink-0" />
                    Deadline: <strong className="ml-0.5">{opp.deadline}</strong>
                  </span>
                  <span className="flex items-center">
                    <MapPin className="w-3.5 h-3.5 mr-1 text-slate-500 shrink-0" />
                    {opp.location}
                  </span>
                </div>

                <a
                  href={opp.link}
                  target="_blank"
                  rel="noopener noreferrer"
                  className="inline-flex items-center justify-center px-4 py-2.5 rounded-xl bg-[#FF5722] hover:bg-[#E64A19] text-white font-bold text-xs transition-colors shadow-md shadow-[#FF5722]/20 cursor-pointer min-h-[44px] self-stretch sm:self-auto"
                >
                  <span>Apply Now</span>
                  <ExternalLink className="w-3.5 h-3.5 ml-1.5 shrink-0" />
                </a>
              </div>
            </div>
          );
        })}
      </div>
    </div>
  );
};
