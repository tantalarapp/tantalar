import { Menu, UnstyledButton } from "@mantine/core";
import { IconChevronDown } from "symbols-react";
import "./choice-button.css";

export interface Choice {
  readonly value: string;
  readonly label: string;
  /** A short state of the choice, for example "Set up". */
  readonly note?: string;
}

/** One button that names the current choice. Its end opens a menu with all choices. */
export function ChoiceButton({ label, value, choices, disabled, onChange }: {
  /** What a person chooses. */
  readonly label: string;
  readonly value: string;
  readonly choices: readonly Choice[];
  readonly disabled?: boolean;
  readonly onChange: (value: string) => void;
}) {
  const current = choices.find((choice) => choice.value === value)?.label ?? "";
  return (
    <Menu position="bottom-end" shadow="md" width="target" withinPortal returnFocus offset={4} classNames={{ item: "tantalar-choice-item" }}>
      <Menu.Target>
        <UnstyledButton type="button" className="tantalar-choice-button" disabled={disabled} aria-label={`${label}: ${current}`}>
          <span className="tantalar-choice-button__label">{current}</span>
          <span className="tantalar-choice-button__end" aria-hidden="true"><IconChevronDown width={10} height={10} fill="currentColor" /></span>
        </UnstyledButton>
      </Menu.Target>
      <Menu.Dropdown aria-label={label}>
        {choices.map((choice) => (
          <Menu.Item key={choice.value} aria-current={choice.value === value || undefined} onClick={() => { if (choice.value !== value) onChange(choice.value); }}>
            <span className="tantalar-choice-item__label">{choice.label}</span>
            {choice.note ? <span className="tantalar-choice-item__note">{choice.note}</span> : null}
          </Menu.Item>
        ))}
      </Menu.Dropdown>
    </Menu>
  );
}
