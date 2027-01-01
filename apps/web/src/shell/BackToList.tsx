/** The way back to the Managed titles list, at the top of the pages of one title. */
import type { MouseEvent } from "react";
import { Button } from "@mantine/core";
import { IconChevronLeft } from "symbols-react";
import { MANAGED_LIST_HREF } from "./managed-list-return";

export function BackToList({ onClick }: { readonly onClick?: (event: MouseEvent) => void }) {
  return <Button component="a" href={MANAGED_LIST_HREF} variant="default" size="sm" className="managed-back" onClick={onClick}
    leftSection={<IconChevronLeft width={12} height={12} fill="currentColor" aria-hidden="true" />}>Back to list</Button>;
}
