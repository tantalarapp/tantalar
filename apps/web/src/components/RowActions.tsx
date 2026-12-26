import type { ReactNode } from "react";
import { Button, Group, Menu } from "@mantine/core";
import { IconChevronDown } from "symbols-react";
import "./row-actions.css";

export interface RowMenuAction {
  readonly label: string;
  readonly onClick: () => void;
  readonly disabled?: boolean;
  /** Destructive actions sit last, after a divider. */
  readonly danger?: boolean;
  /** Why the action is not available, or what it does. */
  readonly title?: string;
  readonly testId?: string;
}

/** Row actions for a table: one visible action, and the others in a More menu. */
export function RowActions({ name, primary, more, busy }: {
  /** Names the row in the menu label. */
  readonly name: string;
  readonly primary: ReactNode;
  readonly more: readonly RowMenuAction[];
  /** An action from the menu is running. The menu is closed then, so the button shows it. */
  readonly busy?: boolean;
}) {
  const item = ({ label, onClick, disabled, danger, title, testId }: RowMenuAction) => (
    <Menu.Item key={label} color={danger ? "red" : undefined} disabled={disabled} title={title} data-testid={testId} onClick={onClick}>{label}</Menu.Item>
  );
  const danger = more.filter(action => action.danger);
  return (
    <Group gap={4} wrap="nowrap" className="tantalar-row-actions">
      {primary}
      <Menu position="bottom-end" shadow="sm" width={176} withinPortal returnFocus>
        <Menu.Target>
          <Button variant="default" size="compact-sm" loading={busy} aria-label={`More actions for ${name}`}
            rightSection={<IconChevronDown width={10} height={10} fill="currentColor" aria-hidden="true" />}>More</Button>
        </Menu.Target>
        <Menu.Dropdown aria-label={`Actions for ${name}`}>
          {more.filter(action => !action.danger).map(item)}
          {danger.length ? <Menu.Divider /> : null}
          {danger.map(item)}
        </Menu.Dropdown>
      </Menu>
    </Group>
  );
}
