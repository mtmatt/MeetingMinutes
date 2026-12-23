import { useQueryClient } from "@tanstack/react-query";
import {
  AlertCircle,
  BookOpen,
  ChevronLeft,
  ChevronRight,
  Download,
  Layers,
  Play,
  RotateCw,
  Sparkles,
} from "lucide-react";
import { useMemo, useState } from "react";
import { api, mediaUrl } from "../api/client";
import type { MeetingDetail, Segment } from "../api/types";
import { useI18n } from "../i18n";
import { clock } from "../lib/format";
import { usePlayer } from "../lib/player";
import { slideUrl } from "./MeetingSlides";
import { KatexFormula, MathRichText } from "./RichMarkdown";
import { useToast } from "./Toast";

const EMPHASIS_RE =
  /(?:必考|會考|考題|期中考|期末考|考試會出|這裡很重要|非常重要|特別注意|一定要記|記起來|關鍵概念|核心重點|核心公式|重點整理|will be on the exam|on the test|midterm|final exam|very important|pay attention|remember this|key concept|key takeaway)/i;

interface StudySection {
  index: number;
  slideId: string | null;
  atSec: number;
  endSec: number;
  ocrTerms: string[];
  segments: Segment[];
  cues: { seg: Segment; cue: string }[];
}

export function StudyModeView({ meeting }: { meeting: MeetingDetail }) {
  const { t } = useI18n();
  const toast = useToast();
  const qc = useQueryClient();
  const { seek } = usePlayer();
  const [subTab, setSubTab] = useState<"slides" | "flashcards">("slides");
  const [activeIdx, setActiveIdx] = useState(0);
  const [cardIdx, setCardIdx] = useState(0);
  const [flipped, setFlipped] = useState(false);
  const [generating, setGenerating] = useState(false);

  const slides = meeting.slides ?? [];
  const guide = meeting.studyGuide ?? null;
  const busy = guide?.status === "queued" || guide?.status === "running";

  // Build slide-anchored sections (or 5-minute chapters when there are no slides)
  const sections: StudySection[] = useMemo(() => {
    const segs = meeting.segments;
    const totalEnd = meeting.durationSec ?? (segs.length ? segs[segs.length - 1]!.end : 0);
    if (slides.length > 0) {
      return slides.map((sl, i) => {
        const start = sl.at;
        const end = i + 1 < slides.length ? slides[i + 1]!.at : Math.max(totalEnd, start + 1);
        const inSlide = segs.filter((seg) => (i === 0 && seg.start < start) || (seg.start >= start - 0.5 && seg.start < end - 0.5));
        const cues = inSlide.flatMap((seg) => {
          const m = seg.text.match(EMPHASIS_RE);
          return m ? [{ seg, cue: m[0] }] : [];
        });
        return { index: i, slideId: sl.id, atSec: start, endSec: end, ocrTerms: sl.ocrTerms ?? [], segments: inSlide, cues };
      });
    }
    const out: StudySection[] = [];
    const step = 300;
    const maxT = Math.max(1, totalEnd);
    for (let i = 0; i * step < maxT; i++) {
      const start = i * step;
      const end = Math.min(maxT, (i + 1) * step);
      const inSec = segs.filter((seg) => seg.start >= start && seg.start < end);
      if (!inSec.length && i > 0) continue;
      const cues = inSec.flatMap((seg) => {
        const m = seg.text.match(EMPHASIS_RE);
        return m ? [{ seg, cue: m[0] }] : [];
      });
      out.push({ index: out.length, slideId: null, atSec: start, endSec: end, ocrTerms: [], segments: inSec, cues });
    }
    return out;
  }, [meeting.durationSec, meeting.segments, slides]);

  const speakerMap = useMemo(() => new Map(meeting.speakers.map((s) => [s.key, s.name])), [meeting.speakers]);
  const sec = sections[Math.min(activeIdx, Math.max(0, sections.length - 1))] ?? null;
  const aiNote = guide?.status === "done" ? guide.slides.find((s) => s.slideIndex === sec?.index) ?? null : null;
  // Avoid duplicating cues when AI examTips already quote the exact detected segment.
  const extraAiTips = useMemo(() => {
    if (!aiNote?.examTips.length) return [];
    const cueTexts = (sec?.cues ?? []).map((c) => c.seg.text.trim());
    return aiNote.examTips.filter((tip) => !cueTexts.some((txt) => txt && (tip.includes(txt.slice(0, 24)) || txt.includes(tip.slice(0, 24)))));
  }, [aiNote, sec]);
  const flashcards = guide?.status === "done" ? guide.flashcards : [];
  const card = flashcards[Math.min(cardIdx, Math.max(0, flashcards.length - 1))] ?? null;

  const generateGuide = async () => {
    setGenerating(true);
    try {
      await api.createStudyGuide(meeting.id);
      await qc.invalidateQueries({ queryKey: ["meeting", meeting.id] });
    } catch (e) {
      toast.error(e);
    } finally {
      setGenerating(false);
    }
  };

  return (
    <div className="study-shell">
      <div className="study-bar">
        <div className="tabs" role="tablist" style={{ margin: 0, borderBottom: "none" }}>
          <button role="tab" aria-selected={subTab === "slides"} onClick={() => setSubTab("slides")}>
            <BookOpen /> {t("study.slideGuide")} <span className="count">{sections.length}</span>
          </button>
          <button role="tab" aria-selected={subTab === "flashcards"} onClick={() => setSubTab("flashcards")}>
            <Layers /> {t("study.flashcards")} <span className="count">{flashcards.length}</span>
          </button>
        </div>
        <div className="study-bar-actions">
          <button type="button" className="btn btn-sm btn-primary" onClick={generateGuide} disabled={generating || busy}>
            {generating || busy ? <span className="spinner" /> : <Sparkles />}
            {guide?.status === "done" ? t("study.regenerate") : t("study.generate")}
          </button>
          {flashcards.length > 0 && (
            <>
              <a className="btn btn-sm btn-ink" href={mediaUrl.ankiApkg(meeting.id)} download>
                <Download /> {t("study.exportApkg")}
              </a>
              <a className="btn btn-sm btn-ghost" href={mediaUrl.ankiTsv(meeting.id)} download>
                TSV
              </a>
            </>
          )}
        </div>
      </div>

      {busy && (
        <div className="callout" role="status">
          <span className="spinner" />
          <div>{t("study.generating")}</div>
        </div>
      )}

      {guide?.status === "done" && guide.overview && (
        <div className="study-overview card">
          <div className="smallcaps">{t("study.overview")}</div>
          <p>
            <MathRichText text={guide.overview} />
          </p>
        </div>
      )}

      {subTab === "slides" && sec && (
        <div className="study-split">
          {/* Left: Slide / Chapter Visual Stage + Strip */}
          <div className="study-left">
            <div className="study-stage card">
              <div className="study-stage-head">
                <span className="mono faint">
                  {sec.index + 1} / {sections.length} · {clock(sec.atSec)}–{clock(sec.endSec)}
                </span>
                <button type="button" className="btn btn-sm btn-ink" onClick={() => seek(sec.atSec, true)}>
                  <Play /> {t("study.playFromHere")}
                </button>
              </div>
              {sec.slideId ? (
                <div className="study-slide-img">
                  <img src={slideUrl(meeting.id, sec.slideId)} alt={aiNote?.title ?? `Slide ${sec.index + 1}`} />
                </div>
              ) : (
                <div className="study-chapter-card">
                  <h3>{aiNote?.title ?? t("study.chapterN", { n: sec.index + 1 })}</h3>
                  <p className="faint mono">
                    {clock(sec.atSec)} — {clock(sec.endSec)}
                  </p>
                </div>
              )}
              <div className="study-pager">
                <button type="button" className="btn btn-sm" disabled={sec.index === 0} onClick={() => setActiveIdx((i) => Math.max(0, i - 1))}>
                  <ChevronLeft /> {t("study.prevSlide")}
                </button>
                <button
                  type="button"
                  className="btn btn-sm"
                  disabled={sec.index >= sections.length - 1}
                  onClick={() => setActiveIdx((i) => Math.min(sections.length - 1, i + 1))}
                >
                  {t("study.nextSlide")} <ChevronRight />
                </button>
              </div>
              {sec.ocrTerms.length > 0 && (
                <div className="study-terms">
                  <span className="faint">{t("study.slideTerms")}:</span>
                  {sec.ocrTerms.map((term) => (
                    <span key={term} className="pill">
                      {term}
                    </span>
                  ))}
                </div>
              )}
            </div>

            {/* Thumbnail / Chapter picker strip */}
            <div className="study-strip">
              {sections.map((item) => (
                <button
                  key={item.index}
                  type="button"
                  className={`study-thumb ${item.index === sec.index ? "is-active" : ""} ${item.cues.length > 0 ? "has-cue" : ""}`}
                  onClick={() => setActiveIdx(item.index)}
                >
                  {item.slideId ? (
                    <img src={slideUrl(meeting.id, item.slideId)} alt={`Slide ${item.index + 1}`} loading="lazy" />
                  ) : (
                    <span className="study-thumb-ch">#{item.index + 1}</span>
                  )}
                  <span className="study-thumb-t mono">{clock(item.atSec)}</span>
                  {item.cues.length > 0 && <span className="study-cue-dot" title={t("study.examCueDetected")} />}
                </button>
              ))}
            </div>
          </div>

          {/* Right: AI Notes, Formulas, Exam Cues & Synced Transcript */}
          <div className="study-right card">
            <h3 className="study-sec-title">{aiNote?.title ?? (sec.slideId ? t("study.slideN", { n: sec.index + 1 }) : t("study.chapterN", { n: sec.index + 1 }))}</h3>

            {/* Exam / Emphasis Cues */}
            {(sec.cues.length > 0 || extraAiTips.length > 0) && (
              <div className="callout warn study-cues">
                <AlertCircle />
                <div>
                  <strong>{t("study.examCuesTitle")}</strong>
                  <ul>
                    {extraAiTips.map((tip, i) => (
                      <li key={`ai-${i}`}>
                        <MathRichText text={tip} />
                      </li>
                    ))}
                    {sec.cues.map(({ seg, cue }) => (
                      <li key={seg.id}>
                        <button type="button" className="ts-link mono" onClick={() => seek(seg.start, true)}>
                          {clock(seg.start)}
                        </button>{" "}
                        <span className="pill warn">{cue}</span> {seg.text}
                      </li>
                    ))}
                  </ul>
                </div>
              </div>
            )}

            {/* AI Key Points */}
            {aiNote && aiNote.bullets.length > 0 && (
              <div className="study-block">
                <div className="smallcaps">{t("study.keyPoints")}</div>
                <ul className="study-bullets">
                  {aiNote.bullets.map((b, i) => (
                    <li key={i}>
                      <MathRichText text={b} />
                    </li>
                  ))}
                </ul>
              </div>
            )}

            {/* KaTeX Formulas */}
            {aiNote && aiNote.formulas.length > 0 && (
              <div className="study-block">
                <div className="smallcaps">{t("study.formulas")}</div>
                <div className="study-formulas">
                  {aiNote.formulas.map((f, i) => (
                    <KatexFormula key={i} latex={f} display />
                  ))}
                </div>
              </div>
            )}

            {/* Exact Lecturer Transcript for this Slide */}
            <div className="study-block">
              <div className="smallcaps">{t("study.slideTranscript")}</div>
              {sec.segments.length === 0 ? (
                <p className="faint">{t("study.noSpeechInSlide")}</p>
              ) : (
                <ul className="study-transcript">
                  {sec.segments.map((seg) => {
                    const isCue = EMPHASIS_RE.test(seg.text);
                    const sp = seg.speaker ? speakerMap.get(seg.speaker) ?? seg.speaker : null;
                    return (
                      <li key={seg.id} className={isCue ? "is-cue" : ""}>
                        <button type="button" className="ts-link mono" onClick={() => seek(seg.start, true)}>
                          {clock(seg.start)}
                        </button>
                        {sp && <span className="study-sp">{sp}</span>}
                        <span>{seg.text}</span>
                      </li>
                    );
                  })}
                </ul>
              )}
            </div>
          </div>
        </div>
      )}

      {subTab === "flashcards" && (
        <div className="study-cards-wrap">
          {flashcards.length === 0 ? (
            <div className="empty">
              <Layers style={{ width: 32, height: 32, opacity: 0.45, marginBottom: 8 }} />
              <h3>{t("study.noFlashcardsTitle")}</h3>
              <p className="muted">{t("study.noFlashcardsBody")}</p>
              <button type="button" className="btn btn-primary" onClick={generateGuide} disabled={generating || busy}>
                <Sparkles /> {t("study.generate")}
              </button>
            </div>
          ) : (
            card && (
              <div className="flashcard-stage">
                <div className="flashcard-meta">
                  <span className="mono faint">
                    {cardIdx + 1} / {flashcards.length}
                  </span>
                  <div className="flashcard-tags">
                    {card.tags.map((tag) => (
                      <span key={tag} className="pill">
                        #{tag}
                      </span>
                    ))}
                    {card.timestampSec != null && (
                      <button type="button" className="ts-link mono" onClick={() => seek(card.timestampSec!, true)}>
                        <Play style={{ width: 11, height: 11 }} /> {clock(card.timestampSec)}
                      </button>
                    )}
                  </div>
                </div>

                <div
                  className={`flashcard card ${flipped ? "is-flipped" : ""}`}
                  role="button"
                  tabIndex={0}
                  onClick={() => setFlipped((f) => !f)}
                  onKeyDown={(e) => (e.key === " " || e.key === "Enter") && setFlipped((f) => !f)}
                >
                  <div className="smallcaps">{flipped ? t("study.cardBack") : t("study.cardFront")}</div>
                  <div className="flashcard-text">
                    <MathRichText text={flipped ? card.back : card.front} />
                  </div>
                  {flipped && card.slideId && (
                    <div className="flashcard-slide">
                      <img src={slideUrl(meeting.id, card.slideId)} alt="Slide reference" />
                    </div>
                  )}
                  <div className="flashcard-hint faint">
                    <RotateCw style={{ width: 13, height: 13 }} /> {t("study.flipHint")}
                  </div>
                </div>

                <div className="flashcard-nav">
                  <button
                    type="button"
                    className="btn"
                    disabled={cardIdx === 0}
                    onClick={() => {
                      setCardIdx((i) => Math.max(0, i - 1));
                      setFlipped(false);
                    }}
                  >
                    <ChevronLeft /> {t("study.prevCard")}
                  </button>
                  <button type="button" className="btn btn-ink" onClick={() => setFlipped((f) => !f)}>
                    <RotateCw /> {t("study.flip")}
                  </button>
                  <button
                    type="button"
                    className="btn"
                    disabled={cardIdx >= flashcards.length - 1}
                    onClick={() => {
                      setCardIdx((i) => Math.min(flashcards.length - 1, i + 1));
                      setFlipped(false);
                    }}
                  >
                    {t("study.nextCard")} <ChevronRight />
                  </button>
                </div>
              </div>
            )
          )}
        </div>
      )}
    </div>
  );
}
