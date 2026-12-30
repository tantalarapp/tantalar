import type { ReactNode } from "react";
import { Button, SegmentedControl, Tooltip, type SegmentedControlProps } from "@mantine/core";
import "./segmented-switch.css";

export type SegmentedSwitchProps = Omit<SegmentedControlProps, "withItemsBorders">;

/**
 * Shared segmented radio switch used across Control and Media.
 * Keeps concentric corners, a recessed track, a raised active pill and no item separators.
 */
export function SegmentedSwitch({ className, ...props }: SegmentedSwitchProps) {
  return (
    <SegmentedControl
      withItemsBorders={false}
      className={className ? `tantalar-segmented ${className}` : "tantalar-segmented"}
      {...props}
    />
  );
}

export interface SegmentedButtonOption<T extends string = string> {
  readonly value: T;
  readonly label: string;
  readonly ariaLabel?: string;
  readonly tooltip?: string;
  readonly content: ReactNode;
}

/**
 * Shared segmented button group for icon or tooltip option bars that keep
 * `role="group"` and `aria-pressed` semantics (for example, layout switchers).
 */
export function SegmentedButtonGroup<T extends string>({
  value,
  options,
  onChange,
  className,
  itemClassName,
  "aria-label": ariaLabel,
}: {
  readonly value: T;
  readonly options: ReadonlyArray<SegmentedButtonOption<T>>;
  readonly onChange: (value: T) => void;
  readonly className?: string;
  readonly itemClassName?: string;
  readonly "aria-label": string;
}) {
  return (
    <div
      role="group"
      aria-label={ariaLabel}
      className={className ? `tantalar-segmented-group ${className}` : "tantalar-segmented-group"}
    >
      {options.map((option) => {
        const button = (
          <Button
            key={option.value}
            variant="default"
            className={itemClassName ? `tantalar-segmented-group__item ${itemClassName}` : "tantalar-segmented-group__item"}
            aria-label={option.ariaLabel ?? option.label}
            aria-pressed={value === option.value}
            onClick={() => onChange(option.value)}
          >
            {option.content}
          </Button>
        );
        return option.tooltip ? (
          <Tooltip key={option.value} label={option.tooltip} openDelay={400} withinPortal>
            {button}
          </Tooltip>
        ) : button;
      })}
    </div>
  );
}
