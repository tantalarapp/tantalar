/**
 * Page actions beside the heading. A page renders its main
 * action, such as "Create profile", in <PageActions>. Inside a Control page it
 * moves into the heading row; elsewhere it renders in place, aligned right.
 */
import { createContext, useContext, type ReactNode } from "react";
import { createPortal } from "react-dom";
import { Group } from "@mantine/core";

export const PageActionsTarget = createContext<HTMLElement | null>(null);

export function PageActions({ children }: { readonly children: ReactNode }) {
  const target = useContext(PageActionsTarget);
  if (target) return createPortal(children, target);
  return <Group justify="flex-end" gap="xs" className="tantalar-page-actions--inline">{children}</Group>;
}
