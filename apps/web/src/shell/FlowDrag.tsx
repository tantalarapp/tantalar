import { useEffect, useRef, useState, type PointerEvent } from "react";
import { Menu } from "@mantine/core";
import { IconCircleGrid3x3Fill } from "symbols-react";
import type { FlowBlock, FlowDefinition, FlowStepBlock } from "@tantalar/contracts";
import { BLOCK_LABELS, type BlockTarget } from "./flow-model";

export type PlaceBlock = (id: string, target: BlockTarget, gap: number) => void;

/** The handle doubles as a keyboard and tap alternative to dragging. */
export function FlowGrip({ block, definition, place, disabled }: {
  block: FlowBlock;
  definition: FlowDefinition;
  place: PlaceBlock;
  disabled: boolean;
}) {
  const title = BLOCK_LABELS[block.type];
  const [opened, setOpened] = useState(false);
  function positions(steps: FlowStepBlock[], target: BlockTarget, label: string) {
    const from = steps.findIndex(step => step.stepId === block.stepId);
    const items = Array.from({ length: steps.length + 1 }, (_, gap) => {
      if (from >= 0 && (gap === from || gap === from + 1)) return null;
      const next = steps[gap];
      return (
        <Menu.Item key={gap} onClick={() => place(block.stepId, target, gap)}>
          {next ? `Before ${BLOCK_LABELS[next.type]} (${next.stepId})` : steps.length ? "At the end" : "First block"}
        </Menu.Item>
      );
    });
    if (!items.some(Boolean)) return null;
    return <><Menu.Label>{label}</Menu.Label>{items}</>;
  }
  return (
    <Menu opened={opened} onChange={setOpened} position="bottom-start" withinPortal shadow="sm">
      <Menu.Target>
        <button type="button" className="flow-grip" disabled={disabled}
          aria-label={`Move ${title}`} title="Drag to reorder or click to choose a position">
          <IconCircleGrid3x3Fill width={14} height={14} fill="currentColor" aria-hidden="true" />
        </button>
      </Menu.Target>
      {opened && (
        <Menu.Dropdown mah="60vh" style={{ overflowY: "auto" }} aria-label={`Move ${title} to`}>
          {positions(definition.steps, { list: "main" }, "Main flow")}
          {block.type !== "logic.if" && definition.steps.map(step => step.type === "logic.if" && (
            <div key={step.stepId}>
              {positions(step.thenSteps, { list: "then", ifId: step.stepId }, `Then · ${step.stepId}`)}
              {positions(step.otherwiseSteps, { list: "otherwise", ifId: step.stepId }, `Otherwise · ${step.stepId}`)}
            </div>
          ))}
        </Menu.Dropdown>
      )}
    </Menu>
  );
}

interface Destination {
  marker: HTMLElement;
  target: BlockTarget;
  gap: number;
}

// A card's top half means before it, its bottom half means after it. Use only
// direct children so the two branches never count as main flow positions.
function destination(canvas: HTMLElement, source: HTMLElement, x: number, y: number): Destination | null {
  const hit = document.elementFromPoint(x, y);
  if (!hit || !canvas.contains(hit) || !hit.closest(".flow-stack--main")) return null;
  const branch = hit.closest<HTMLElement>(".flow-branch");
  if (branch && source.dataset.kind === "logic.if") return null;
  const stack = branch?.querySelector(".flow-stack") ?? canvas.querySelector(".flow-stack--main");
  if (!stack) return null;
  const trigger = stack.querySelector(":scope > [data-trigger]");
  if (trigger && y < trigger.getBoundingClientRect().bottom) return null;
  const cards = Array.from(stack.querySelectorAll<HTMLElement>(":scope > [data-step]"));
  const from = cards.indexOf(source);
  const gap = cards.filter((card, index) => {
    const rect = card.getBoundingClientRect();
    // Dropping directly on a neighbour always swaps the pair.
    if (from >= 0 && Math.abs(index - from) === 1 && card.contains(hit)) return index > from;
    return y >= rect.top + rect.height / 2;
  }).length;
  if (cards[gap] === source || cards[gap - 1] === source) return null;
  const marker = cards[gap] ?? stack.querySelector<HTMLElement>(":scope > .flow-append");
  if (!marker) return null;
  const target: BlockTarget = branch
    ? { list: branch.dataset.branch === "then" ? "then" : "otherwise", ifId: branch.dataset.condition! }
    : { list: "main" };
  return { marker, target, gap };
}

/** Keep the diagram still while aiming. Only a completed drop edits the draft. */
export function useFlowDrag(definition: FlowDefinition | undefined, busy: boolean) {
  const cleanup = useRef<(() => void) | null>(null);
  useEffect(() => () => cleanup.current?.(), [definition, busy]);

  return function start(event: PointerEvent<HTMLElement>, place: PlaceBlock) {
    if (!event.isPrimary || event.button !== 0 || cleanup.current) return;
    const target = event.target as HTMLElement;
    const grip = target.closest<HTMLButtonElement>(".flow-grip");
    if (!grip && (event.pointerType !== "mouse" || !target.closest(".flow-block__sentence"))) return;
    const source = target.closest<HTMLElement>("[data-step]");
    if (!source || source.querySelector(".flow-grip:disabled")) return;
    const canvas = event.currentTarget;
    const { pointerId, clientX, clientY } = event;
    let x = clientX, y = clientY;
    let frame = 0;
    let ghost: HTMLElement | null = null;
    let drop: Destination | null = null;

    const update = () => {
      if (!ghost) return;
      const dy = y < 112 ? -12 : y > window.innerHeight - 48 ? 12 : 0;
      if (dy) window.scrollBy(0, dy);
      const next = destination(canvas, source, x, y);
      if (next?.marker !== drop?.marker) {
        drop?.marker.removeAttribute("data-drop");
        next?.marker.setAttribute("data-drop", "");
      }
      drop = next;
      ghost.toggleAttribute("data-valid", Boolean(drop));
      const left = Math.max(8, Math.min(x + 12, window.innerWidth - ghost.offsetWidth - 8));
      ghost.style.transform = `translate3d(${left}px, ${Math.max(8, y - 52)}px, 0)`;
      frame = dy ? requestAnimationFrame(update) : 0;
    };

    const move = (e: globalThis.PointerEvent) => {
      if (e.pointerId !== pointerId) return;
      x = e.clientX;
      y = e.clientY;
      if (!ghost) {
        if (Math.hypot(x - clientX, y - clientY) < 5) return;
        canvas.setPointerCapture(pointerId);
        source.setAttribute("data-dragging", "");
        canvas.setAttribute("data-dragging", "");
        ghost = document.createElement("div");
        ghost.className = "flow-drag-preview";
        ghost.setAttribute("aria-hidden", "true");
        ghost.textContent = source.querySelector(".flow-block__title")!.textContent;
        document.body.append(ghost);
      }
      if (!frame) frame = requestAnimationFrame(update);
    };

    const stop = () => {
      cancelAnimationFrame(frame);
      window.removeEventListener("pointermove", move);
      window.removeEventListener("pointerup", end);
      window.removeEventListener("pointercancel", cancel);
      window.removeEventListener("keydown", escape);
      window.removeEventListener("blur", stop);
      canvas.removeEventListener("lostpointercapture", cancel);
      if (canvas.hasPointerCapture(pointerId)) canvas.releasePointerCapture(pointerId);
      drop?.marker.removeAttribute("data-drop");
      source.removeAttribute("data-dragging");
      canvas.removeAttribute("data-dragging");
      ghost?.remove();
      cleanup.current = null;
    };
    function cancel(e: globalThis.PointerEvent) {
      if (e.pointerId === pointerId && (e.target === canvas || e.type === "pointercancel")) stop();
    }
    function escape(e: KeyboardEvent) {
      if (e.key === "Escape") stop();
    }
    const end = (e: globalThis.PointerEvent) => {
      if (e.pointerId !== pointerId) return;
      const result = ghost && destination(canvas, source, e.clientX, e.clientY);
      stop();
      if (result) place(source.dataset.step!, result.target, result.gap);
    };
    cleanup.current = stop;
    window.addEventListener("pointermove", move);
    window.addEventListener("pointerup", end);
    window.addEventListener("pointercancel", cancel);
    window.addEventListener("keydown", escape);
    window.addEventListener("blur", stop);
    canvas.addEventListener("lostpointercapture", cancel);
  };
}
