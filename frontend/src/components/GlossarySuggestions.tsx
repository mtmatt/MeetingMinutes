import { useQuery, useQueryClient } from "@tanstack/react-query";
import { Plus, Sparkles, X } from "lucide-react";
import { useState } from "react";
import { api } from "../api/client";
import type { Glossary } from "../api/types";
import { useI18n } from "../i18n";
import { useToast } from "./Toast";

/**
 * Surfaces candidate ASR terms automatically distilled from the user's manual transcript
 * edits, accepted AI refinement fixes, and slide OCR extractions.
 */
export function GlossarySuggestions({ glossaries }: { glossaries: Glossary[] }) {
  const { t } = useI18n();
  const toast = useToast();
  const qc = useQueryClient();
  const { data } = useQuery({
    queryKey: ["glossary-suggestions"],
    queryFn: api.glossarySuggestions,
    staleTime: 30_000,
  });
  const [targetId, setTargetId] = useState<string>("");
  const [busyTerm, setBusyTerm] = useState<string | null>(null);
  const suggestions = data?.suggestions ?? [];
  if (suggestions.length === 0) return null;

  const resolvedGlossaryId = targetId || glossaries[0]?.id || "";

  const accept = async (term: string) => {
    setBusyTerm(term);
    try {
      await api.acceptGlossarySuggestion(
        resolvedGlossaryId ? { terms: [term], glossaryId: resolvedGlossaryId } : { terms: [term], newGlossaryName: t("flywheel.defaultGlossaryName") },
      );
      await qc.invalidateQueries({ queryKey: ["glossaries"] });
      await qc.invalidateQueries({ queryKey: ["glossary-suggestions"] });
      toast.show(t("flywheel.termAdded", { term }));
    } catch (e) {
      toast.error(e);
    } finally {
      setBusyTerm(null);
    }
  };

  const dismiss = async (term: string) => {
    try {
      await api.dismissGlossarySuggestion(term);
      await qc.invalidateQueries({ queryKey: ["glossary-suggestions"] });
    } catch (e) {
      toast.error(e);
    }
  };

  return (
    <section className="card flywheel-suggestions">
      <div className="flywheel-head">
        <div>
          <div className="smallcaps">
            <Sparkles style={{ width: 13, height: 13, verticalAlign: "-2px", marginRight: 5 }} />
            {t("flywheel.suggestionsTitle")}
          </div>
          <p className="muted" style={{ marginTop: 2 }}>{t("flywheel.suggestionsBody")}</p>
        </div>
        {glossaries.length > 0 && (
          <select
            className="select"
            style={{ width: "auto" }}
            value={resolvedGlossaryId}
            onChange={(e) => setTargetId(e.target.value)}
            aria-label={t("flywheel.targetGlossary")}
          >
            {glossaries.map((g) => (
              <option key={g.id} value={g.id}>
                {g.name}
              </option>
            ))}
          </select>
        )}
      </div>

      <ul className="flywheel-chip-list">
        {suggestions.slice(0, 15).map((s) => {
          const ex = s.examples.find((e) => e.wrong);
          return (
            <li key={s.term} className="flywheel-chip">
              <div className="flywheel-chip-info">
                <strong>{s.term}</strong>
                {ex && (
                  <span className="faint" style={{ fontSize: "var(--step--2)" }}>
                    {ex.wrong} → {ex.right}
                  </span>
                )}
                <span className="pill">{t("flywheel.seenN", { n: s.count })}</span>
              </div>
              <div className="flywheel-chip-actions">
                <button type="button" className="btn btn-sm btn-ink" disabled={busyTerm === s.term} onClick={() => void accept(s.term)}>
                  <Plus /> {t("flywheel.addTerm")}
                </button>
                <button type="button" className="icon-btn sm" onClick={() => void dismiss(s.term)} aria-label={t("common.close")}>
                  <X />
                </button>
              </div>
            </li>
          );
        })}
      </ul>
    </section>
  );
}
