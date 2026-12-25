import React, { useCallback, useState } from "react";
import {
  BaseEdge,
  EdgeLabelRenderer,
  EdgeProps,
  getBezierPath,
  useReactFlow,
} from "@xyflow/react";
import { Scissors } from "lucide-react";
import { useEdgeInteraction } from "./Canvas";

export const DeletableEdge: React.FC<EdgeProps> = React.memo(({
  id,
  sourceX,
  sourceY,
  targetX,
  targetY,
  sourcePosition,
  targetPosition,
  style,
  markerEnd,
  label,
  selected,
}) => {
  const { deleteElements } = useReactFlow();
  const { hoveredEdgeId, cancelHoverClear, scheduleHoverClear } = useEdgeInteraction();
  const [selfHovered, setSelfHovered] = useState(false);

  const [edgePath, labelX, labelY] = getBezierPath({
    sourceX,
    sourceY,
    sourcePosition,
    targetX,
    targetY,
    targetPosition,
  });

  const isVisible = Boolean(selected) || hoveredEdgeId === id || selfHovered;
  const strokeColor =
    typeof style?.stroke === "string" && style.stroke ? style.stroke : undefined;

  const handleDelete = useCallback(
    (event: React.MouseEvent<HTMLButtonElement>) => {
      event.preventDefault();
      event.stopPropagation();
      void deleteElements({ edges: [{ id }] });
    },
    [deleteElements, id]
  );

  const handlePointerDown = useCallback((event: React.PointerEvent<HTMLButtonElement>) => {
    event.stopPropagation();
  }, []);

  const handleMouseEnter = useCallback(() => {
    cancelHoverClear();
    setSelfHovered(true);
  }, [cancelHoverClear]);

  const handleMouseLeave = useCallback(() => {
    setSelfHovered(false);
    scheduleHoverClear();
  }, [scheduleHoverClear]);

  const labelText = typeof label === "string" && label.trim() ? label.trim() : null;

  return (
    <>
      <BaseEdge
        id={id}
        path={edgePath}
        markerEnd={markerEnd}
        style={style}
        interactionWidth={24}
      />
      {(labelText || isVisible) && (
        <EdgeLabelRenderer>
          <div
            className="rs-edge-overlay nodrag nopan"
            style={{
              transform: `translate(-50%, -50%) translate(${labelX}px, ${labelY}px)`,
            }}
            onMouseEnter={handleMouseEnter}
            onMouseLeave={handleMouseLeave}
          >
            {labelText && (
              <span
                className="rs-edge-label-pill"
                style={strokeColor ? { borderColor: strokeColor } : undefined}
              >
                {labelText}
              </span>
            )}
            {isVisible && (
              <button
                type="button"
                className="rs-edge-delete-btn"
                title="Cut / delete connection"
                aria-label="Delete connection"
                onPointerDown={handlePointerDown}
                onClick={handleDelete}
              >
                <Scissors size={12} aria-hidden="true" />
              </button>
            )}
          </div>
        </EdgeLabelRenderer>
      )}
    </>
  );
});

DeletableEdge.displayName = "DeletableEdge";
