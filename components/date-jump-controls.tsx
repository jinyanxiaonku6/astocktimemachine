"use client";

import { useEffect, useState } from "react";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { cn } from "@/lib/utils";

export function DateConfirmInput({
  value,
  min,
  max,
  onConfirm,
  ariaLabel,
  className,
}: {
  value: string;
  min: string;
  max?: string;
  onConfirm: (date: string) => void;
  ariaLabel: string;
  className?: string;
}) {
  const [draft, setDraft] = useState(value);

  useEffect(() => {
    setDraft(value);
  }, [value]);

  const valid =
    /^\d{4}-\d{2}-\d{2}$/.test(draft) &&
    (!min || draft >= min) &&
    (!max || draft <= max);
  const canConfirm = valid && draft !== value;

  function confirm() {
    if (!canConfirm) return;
    onConfirm(draft);
  }

  return (
    <div className="flex items-center gap-1.5">
      <Input
        type="date"
        min={min}
        max={max}
        value={draft}
        aria-label={ariaLabel}
        title={ariaLabel}
        lang="zh-CN"
        className={className}
        onChange={(event) => {
          if (event.target.value) setDraft(event.target.value);
        }}
        onKeyDown={(event) => {
          if (event.key === "Enter") {
            event.preventDefault();
            confirm();
          }
        }}
      />
      <Button type="button" size="sm" disabled={!canConfirm} onClick={confirm}>
        确定
      </Button>
    </div>
  );
}

export function DateJumpControls({
  asOf,
  dateMin,
  dateMax,
  nextTradingDay,
  next5TradingDay,
  onGoToDate,
  className,
}: {
  asOf: string;
  dateMin: string;
  dateMax?: string;
  nextTradingDay: string | null | undefined;
  next5TradingDay: string | null | undefined;
  onGoToDate: (next: string | null | undefined) => void;
  className?: string;
}) {
  return (
    <div className={cn("flex w-full min-w-0 flex-col gap-1.5", className)}>
      <div className="flex flex-wrap items-center gap-1.5">
        <Button variant="outline" size="sm" disabled={!nextTradingDay} onClick={() => onGoToDate(nextTradingDay)}>
          后一交易日
        </Button>
        <Button variant="outline" size="sm" disabled={!next5TradingDay} onClick={() => onGoToDate(next5TradingDay)}>
          后5个交易日
        </Button>
      </div>
      <div className="flex min-w-0 flex-wrap items-center gap-1.5">
        <span className="shrink-0 text-xs text-muted-foreground">自选时间</span>
        <DateConfirmInput
          value={asOf}
          min={dateMin}
          max={dateMax}
          ariaLabel="自选时间"
          className="h-9 w-[11.5rem] max-w-full bg-background"
          onConfirm={onGoToDate}
        />
      </div>
    </div>
  );
}
