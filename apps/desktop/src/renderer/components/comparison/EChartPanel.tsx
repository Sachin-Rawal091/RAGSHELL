import React, { useEffect, useRef, useState } from "react";
import * as echarts from "echarts/core";
import {
  BarChart,
  BoxplotChart,
  CustomChart,
  LineChart,
  ScatterChart,
} from "echarts/charts";
import {
  AriaComponent,
  BrushComponent,
  DataZoomComponent,
  GridComponent,
  LegendComponent,
  MarkAreaComponent,
  MarkLineComponent,
  MarkPointComponent,
  ToolboxComponent,
  TooltipComponent,
} from "echarts/components";
import { CanvasRenderer } from "echarts/renderers";
import type { EChartsCoreOption } from "echarts/core";
import { resolveEChartsTheme, type EChartsThemeTokens } from "./echartsTheme";

echarts.use([
  BarChart,
  LineChart,
  BoxplotChart,
  CustomChart,
  ScatterChart,
  GridComponent,
  TooltipComponent,
  LegendComponent,
  DataZoomComponent,
  ToolboxComponent,
  BrushComponent,
  MarkLineComponent,
  MarkAreaComponent,
  MarkPointComponent,
  AriaComponent,
  CanvasRenderer,
]);

export interface EChartPanelProps {
  height?: number;
  ariaLabel: string;
  buildOption: (theme: EChartsThemeTokens) => EChartsCoreOption;
  onPointClick?: (params: Record<string, unknown>) => void;
  className?: string;
}

export const EChartPanel: React.FC<EChartPanelProps> = ({
  height = 280,
  ariaLabel,
  buildOption,
  onPointClick,
  className,
}) => {
  const containerRef = useRef<HTMLDivElement | null>(null);
  const chartRef = useRef<echarts.ECharts | null>(null);
  const onClickRef = useRef(onPointClick);
  onClickRef.current = onPointClick;

  const [themeVersion, setThemeVersion] = useState(0);

  // Watch live theme/preset/custom-hex/reducedMotion mutations on documentElement
  useEffect(() => {
    if (typeof MutationObserver === "undefined" || typeof document === "undefined") return;
    const obs = new MutationObserver(() => {
      setThemeVersion((v) => v + 1);
    });
    obs.observe(document.documentElement, {
      attributes: true,
      attributeFilter: ["style", "data-bg-preset", "data-border-intensity", "data-reduced-motion"],
    });
    return () => obs.disconnect();
  }, []);

  useEffect(() => {
    const el = containerRef.current;
    if (!el) return;

    if (!chartRef.current) {
      chartRef.current = echarts.init(el, undefined, { renderer: "canvas" });
      chartRef.current.on("click", (params: unknown) => {
        if (onClickRef.current && params && typeof params === "object") {
          onClickRef.current(params as Record<string, unknown>);
        }
      });
    }

    const theme = resolveEChartsTheme();
    const option = buildOption(theme);
    chartRef.current.setOption(
      {
        backgroundColor: "transparent",
        animation: !theme.reducedMotion,
        aria: { enabled: true },
        textStyle: {
          color: theme.textPrimary,
          fontFamily: theme.fontFamily,
        },
        ...option,
      },
      { notMerge: true }
    );
  }, [buildOption, themeVersion]);

  useEffect(() => {
    const el = containerRef.current;
    if (!el || typeof ResizeObserver === "undefined") return;
    const ro = new ResizeObserver(() => {
      chartRef.current?.resize();
    });
    ro.observe(el);
    return () => ro.disconnect();
  }, []);

  useEffect(() => {
    return () => {
      chartRef.current?.dispose();
      chartRef.current = null;
    };
  }, []);

  return (
    <div
      ref={containerRef}
      role="img"
      aria-label={ariaLabel}
      className={className}
      style={{ width: "100%", height: `${height}px` }}
    />
  );
};
