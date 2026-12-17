"use client";

import { useEffect, useRef, useState, type KeyboardEvent, type Ref } from "react";
import { Field, SelectField } from "@/app/_components/form-ui";
import { searchStyleGroups, type StyleOptionGroup, type StyleSearchResult } from "@/lib/styles/search";

type StylePickerProps = {
  groups: StyleOptionGroup[];
  /** The style selected when the picker mounts: the entry's, the echoed one, or "" for none. */
  initialStyleId: string;
  error?: string;
};

/**
 * The entry form's style picker (#53): a search field that narrows a native
 * `<select name="styleId">`. Its search and selection start from
 * `initialStyleId` whenever it mounts, so the form remounts it (key) to reset it.
 */
export function StylePicker({ groups, initialStyleId, error }: StylePickerProps) {
  const [query, setQuery] = useState("");
  const [styleId, setStyleId] = useState(initialStyleId);
  const selectRef = useRef<HTMLSelectElement>(null);
  // The select can hold a choice React never saw: a pick made before
  // hydration, or a value the browser restored. Hydration doesn't read it, so
  // take it from the select on mount and before each search; otherwise the
  // next search could leave out the option the form would submit.
  useEffect(() => followSelect(selectRef.current, setStyleId), []);
  return (
    <StylePickerView
      groups={groups}
      query={query}
      styleId={styleId}
      error={error}
      selectRef={selectRef}
      onQueryChange={(next) => {
        followSelect(selectRef.current, setStyleId);
        setQuery(next);
      }}
      onStyleChange={setStyleId}
    />
  );
}

/** Takes the select's live value as the kept selection, when the select is mounted. */
function followSelect(select: HTMLSelectElement | null, setStyleId: (styleId: string) => void) {
  if (select) setStyleId(select.value);
}

type StylePickerViewProps = {
  groups: StyleOptionGroup[];
  query: string;
  /** The selected style ("" for none); always listed, even when it doesn't match. */
  styleId: string;
  error?: string;
  /** The select element, so StylePicker can read its live value. */
  selectRef?: Ref<HTMLSelectElement>;
  onQueryChange: (query: string) => void;
  onStyleChange: (styleId: string) => void;
};

/**
 * The picker for a given search and selection: rendered by StylePicker, and
 * directly by render tests.
 *
 * Options that don't match are left out of the render, not hidden: iOS Safari
 * ignores `hidden` and `display: none` on `<option>`. The select stays
 * uncontrolled (`defaultValue`), because React 19 resets the form after every
 * action and a reset selects each select's default option, which React marks
 * only for `defaultValue`. Removing options can't change the selection,
 * because the selected one is always rendered and keeps its place; StylePicker
 * follows the user's choice through `onChange`, and the select's live value
 * through `selectRef`.
 */
export function StylePickerView({
  groups,
  query,
  styleId,
  error,
  selectRef,
  onQueryChange,
  onStyleChange,
}: StylePickerViewProps) {
  const result = searchStyleGroups(groups, query, styleId);
  return (
    <div className="flex flex-col gap-3">
      <div className="flex flex-col gap-1">
        <Field
          label="스타일 검색"
          type="search"
          value={query}
          onChange={(event) => onQueryChange(event.target.value)}
          onKeyDown={keepEnterFromSubmitting}
          placeholder="예: IPA, Stout, 21A"
          autoComplete="off"
          autoCorrect="off"
          autoCapitalize="none"
          spellCheck={false}
        />
        <p aria-live="polite" className="min-h-4 text-xs text-black/60 dark:text-white/60">
          {searchStatus(result)}
        </p>
      </div>
      <SelectField
        label="스타일 (BJCP 2021)"
        name="styleId"
        ref={selectRef}
        defaultValue={styleId}
        onChange={(event) => onStyleChange(event.target.value)}
        error={error}
        required
      >
        <option value="">스타일 선택</option>
        {result.groups.map((group) => (
          <optgroup key={group.number} label={`${group.number}. ${group.name}`}>
            {group.styles.map((style) => (
              <option key={style.id} value={style.id}>
                {style.id} {style.name}
              </option>
            ))}
          </optgroup>
        ))}
      </SelectField>
    </div>
  );
}

/** The polite announcement under the search field: empty until there is a query. */
function searchStatus(result: StyleSearchResult): string {
  if (!result.active) return "";
  return result.matches > 0 ? `일치하는 스타일 ${result.matches}개` : "일치하는 스타일이 없습니다.";
}

/** Enter in a text field submits its form; in the search field it would submit whatever style is selected. */
function keepEnterFromSubmitting(event: KeyboardEvent<HTMLInputElement>) {
  if (event.key === "Enter" && !event.nativeEvent.isComposing) event.preventDefault();
}
