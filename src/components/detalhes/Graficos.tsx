// components/detalhes/Graficos.tsx — os gráficos do modal do link, em ECharts.
//
// Padrão CBPF (skill cbpf-grafana-dashboard): arrastar seleciona um trecho e
// aproxima, duplo clique volta ao período inteiro, dica em pt-BR, linhas de
// limite (capacidade; limiares do transceiver), a página rola por cima do
// gráfico (sem dataZoom "inside", que prende a roda e o dedo) e, em tela de
// toque, arrastar é rolar — sem seleção de trecho.
//
// A dica fica PRESA dentro do gráfico (confine): nada sai do quadro do modal.
// Só os módulos usados entram no pacote, e o pacote todo só é baixado quando o
// modal abre (sobDemanda.tsx).

import React from 'react';
import * as echarts from 'echarts/core';
import { LineChart } from 'echarts/charts';
import { BrushComponent, DataZoomComponent, GridComponent, MarkLineComponent, TooltipComponent } from 'echarts/components';
import { CanvasRenderer } from 'echarts/renderers';
import type { EChartsCoreOption } from 'echarts/core';
import type { Amostras } from '../../cartao/types';
import type { Direcao } from '../../cartao/utils/optica';
import { formatBitsPerSec, formatCapacidade, niceCeil, niceStep, fmtAxisBps } from '../../utils/format';
import { ChaveErro, fmtPacotes, SeriesErros } from '../../utils/errosInterface';

echarts.use([LineChart, GridComponent, TooltipComponent, DataZoomComponent, MarkLineComponent, BrushComponent, CanvasRenderer]);

/** As cores que o gráfico precisa, vindas do modal (tema claro/escuro). */
export interface CoresGrafico {
  texto: string;
  suave: string;
  grade: string;
  fundoDica: string;
  bordaDica: string;
  entrada: string;
  saida: string;
  aviso: string;
  critico: string;
}

const TOQUE = typeof window !== 'undefined' && !!window.matchMedia?.('(pointer: coarse)').matches;

const pad2 = (n: number) => String(n).padStart(2, '0');
/** "13/12 14:05" — com o dia só quando o período passa de um dia. */
function fmtHora(t: number, comDia: boolean, comSeg = false): string {
  const d = new Date(t);
  const h = `${pad2(d.getHours())}:${pad2(d.getMinutes())}${comSeg ? ':' + pad2(d.getSeconds()) : ''}`;
  return comDia ? `${pad2(d.getDate())}/${pad2(d.getMonth() + 1)} ${h}` : h;
}

const marca = (c: string, linha = false) =>
  `<span style="display:inline-block;width:12px;height:${linha ? 2 : 8}px;border-radius:2px;background:${c};margin-right:6px;vertical-align:middle"></span>`;

const pares = (a?: Amostras, limpa?: (v: number) => number | null): Array<[number, number | null]> =>
  a ? a.t.map((t, i) => [t, limpa ? limpa(a.v[i]) : a.v[i]]) : [];

/** Trecho aproximado [início, fim] em ms; null = período inteiro. */
export type Faixa = [number, number] | null;

/** Monta o ECharts num div e mostra o trecho `faixa`, que quem manda é o modal: o arraste e o duplo clique
 *  só PEDEM a troca (onFaixa). Assim os números embaixo do gráfico usam o mesmo trecho, e o zoom não se perde
 *  quando o refresh do painel traz dados novos (as opções são refeitas e o trecho é reaplicado). */
function useEcharts(opcoes: EChartsCoreOption, faixa?: Faixa, onFaixa?: (f: Faixa) => void) {
  const ref = React.useRef<HTMLDivElement>(null);
  const graf = React.useRef<echarts.ECharts | null>(null);
  const zoomCb = React.useRef(onFaixa);
  zoomCb.current = onFaixa;

  React.useEffect(() => {
    const el = ref.current;
    if (!el) return;
    const c = echarts.init(el, undefined, { renderer: 'canvas' });
    graf.current = c;
    const volta = () => zoomCb.current?.(null);
    if (!TOQUE) {
      c.on('brushEnd', (p: any) => {
        const area = p?.areas?.[0];
        const r = area?.coordRange as [number, number] | undefined;
        c.dispatchAction({ type: 'brush', areas: [] });
        if (!r || Math.abs(r[1] - r[0]) < 1000) return;
        zoomCb.current?.([Math.min(r[0], r[1]), Math.max(r[0], r[1])]);
      });
    }
    c.getZr().on('dblclick', volta);
    const ro = new ResizeObserver(() => c.resize());
    ro.observe(el);
    return () => { ro.disconnect(); c.dispose(); graf.current = null; };
  }, []);

  React.useEffect(() => {
    const c = graf.current;
    if (!c) return;
    c.setOption(opcoes, { notMerge: true, lazyUpdate: true });
    // O arraste: brush de linha no eixo X, sempre ligado (sem a barra de
    // ferramentas). No toque fica desligado: arrastar rola a página.
    if (!TOQUE) {
      c.dispatchAction({ type: 'takeGlobalCursor', key: 'brush', brushOption: { brushType: 'lineX', brushMode: 'single' } });
    }
    if (faixa) c.dispatchAction({ type: 'dataZoom', startValue: faixa[0], endValue: faixa[1] });
  }, [opcoes, faixa]);

  return ref;
}

const base = (k: CoresGrafico, comDia: boolean, fmtY: (v: number) => string, min?: number, max?: number, intervalo?: number) => ({
  animation: false,
  grid: { left: 8, right: 14, top: 14, bottom: 6, containLabel: true },
  xAxis: {
    type: 'time',
    axisLine: { lineStyle: { color: k.grade } },
    axisTick: { show: false },
    splitLine: { show: false },
    axisLabel: { color: k.suave, fontSize: 11, hideOverlap: true, formatter: (v: number) => fmtHora(v, comDia) },
  },
  yAxis: {
    type: 'value', min, max, splitNumber: 4, interval: intervalo,
    axisLabel: { color: k.suave, fontSize: 11, formatter: fmtY },
    splitLine: { lineStyle: { color: k.grade } },
  },
  dataZoom: [{ type: 'slider', show: false, xAxisIndex: 0, filterMode: 'none' }],
  brush: { toolbox: [], xAxisIndex: 0, brushStyle: { color: 'rgba(88,166,255,.15)', borderColor: 'rgba(88,166,255,.6)', borderWidth: 1 } },
  tooltip: {
    trigger: 'axis', confine: true, backgroundColor: k.fundoDica, borderColor: k.bordaDica, borderWidth: 1,
    textStyle: { color: k.texto, fontSize: 12 }, extraCssText: 'box-shadow:0 6px 18px rgba(0,0,0,.35);border-radius:8px;',
    axisPointer: { type: 'line', lineStyle: { color: k.suave, width: 1 } },
  },
});

// ─────────────────────────────────────────────────────────────── tráfego

export function GraficoTrafego({ rx, tx, rxPico, txPico, speed, cores: k, altura, faixa, onFaixa }: {
  rx?: Amostras; tx?: Amostras; rxPico?: Amostras; txPico?: Amostras; speed?: number;
  cores: CoresGrafico; altura: number; faixa?: Faixa; onFaixa?: (f: Faixa) => void;
}) {
  const opcoes = React.useMemo<EChartsCoreOption>(() => {
    // Valor acima da capacidade é erro de contador gravado no Zabbix (ex.: 108 Gb/s num link de 100G): não entra
    // na escala — senão um único ponto assim achata o gráfico inteiro. A linha passa do topo e é cortada.
    const limite = speed || Infinity;
    const todos = [rx, tx, rxPico, txPico].flatMap((a) => (a ? a.v.filter((v) => v <= limite) : []));
    const ts = [rx, tx].flatMap((a) => (a && a.t.length ? [a.t[0], a.t[a.t.length - 1]] : []));
    const comDia = ts.length > 0 && Math.max(...ts) - Math.min(...ts) > 20 * 3600e3;
    const pico = Math.max(0, ...todos);
    // Teto redondo; a capacidade não empurra o topo (980 Mb/s num link de 1 Gb
    // não vira escala de 2 Gb/s) — a mesma regra do cartão.
    let topo = niceCeil((pico || 1) * 1.05);
    if (speed && pico <= speed && topo > speed) topo = speed;
    const capVisivel = !!speed && speed <= topo;
    const pct = (v?: number | null) => (speed && v != null ? ` <span style="color:${k.suave}">(${((v / speed) * 100).toFixed(1).replace('.', ',')}%)</span>` : '');
    const linha = (nome: string, cor: string, dados: Array<[number, number | null]>, extra: object = {}) => ({
      name: nome, type: 'line', data: dados, showSymbol: false, symbol: 'circle', symbolSize: 5,
      lineStyle: { color: cor, width: 2 }, itemStyle: { color: cor }, emphasis: { disabled: true }, ...extra,
    });
    const series: any[] = [
      linha('↓ Entrada', k.entrada, pares(rx), {
        areaStyle: { color: new echarts.graphic.LinearGradient(0, 0, 0, 1, [
          { offset: 0, color: k.entrada + '55' }, { offset: 1, color: k.entrada + '08' }]) },
        markLine: capVisivel ? {
          silent: true, symbol: 'none',
          lineStyle: { color: k.suave, type: [6, 5], width: 1 },
          label: { position: 'insideEndTop', color: k.suave, fontSize: 11, formatter: `capacidade ${formatCapacidade(speed).replace('/s', '')}` },
          data: [{ yAxis: speed }],
        } : undefined,
      }),
      linha('↑ Saída', k.saida, pares(tx)),
    ];
    // Pico de cada bloco (só nas janelas longas): linha fina e clara acima da média.
    if (rxPico) series.push(linha('pico ↓', k.entrada, pares(rxPico), { lineStyle: { color: k.entrada, width: 1, opacity: 0.45, type: [3, 3] } }));
    if (txPico) series.push(linha('pico ↑', k.saida, pares(txPico), { lineStyle: { color: k.saida, width: 1, opacity: 0.45, type: [3, 3] } }));
    // Passo redondo que divide o topo: com o topo na capacidade (100 Gb/s) o eixo saía 30/60/90/100, o 90 colado no 100.
    const passo = niceStep(topo / 4);
    const b = base(k, comDia, fmtAxisBps, 0, topo, Math.abs(topo / passo - Math.round(topo / passo)) < 1e-6 ? passo : undefined);
    return {
      ...b,
      tooltip: {
        ...b.tooltip,
        formatter: (ps: any[]) => {
          if (!ps?.length) return '';
          const t = ps[0].value[0] as number;
          const linhas = ps.map((p) => {
            const v = p.value[1] as number | null;
            const ehPico = String(p.seriesName).startsWith('pico');
            return `<div style="display:flex;justify-content:space-between;gap:16px;margin-top:3px">
              <span>${marca(p.color, ehPico)}${p.seriesName}</span>
              <b style="font-variant-numeric:tabular-nums">${formatBitsPerSec(v ?? undefined)}${ehPico ? '' : pct(v)}</b></div>`;
          }).join('');
          return `<div style="font-weight:600;margin-bottom:2px">${new Date(t).toLocaleString('pt-BR')}</div>${linhas}`;
        },
      },
      series,
    };
  }, [rx, tx, rxPico, txPico, speed, k]);
  const ref = useEcharts(opcoes, faixa, onFaixa);
  return <div ref={ref} style={{ width: '100%', height: altura }} role="img" aria-label="Tráfego de entrada e saída da interface ao longo do tempo" />;
}

// ─────────────────────────────────────────────────────────────── erros e descartes

/** Erro em vermelho, descarte em laranja; entrada contínua, saída tracejada (a cor nunca é a única diferença). */
export const LINHAS_ERRO: Array<{ chave: ChaveErro; nome: string; cor: 'critico' | 'aviso'; tracejada: boolean }> = [
  { chave: 'errosIn', nome: '↓ Erros na entrada', cor: 'critico', tracejada: false },
  { chave: 'errosOut', nome: '↑ Erros na saída', cor: 'critico', tracejada: true },
  { chave: 'descartesIn', nome: '↓ Descartes na entrada', cor: 'aviso', tracejada: false },
  { chave: 'descartesOut', nome: '↑ Descartes na saída', cor: 'aviso', tracejada: true },
];

export function GraficoErros({ series: s, cores: k, altura, faixa, onFaixa }: {
  series: SeriesErros; cores: CoresGrafico; altura: number; faixa?: Faixa; onFaixa?: (f: Faixa) => void;
}) {
  const opcoes = React.useMemo<EChartsCoreOption>(() => {
    // Só as que tiveram alguma ocorrência: quatro linhas coladas no zero não dizem nada (a tabela embaixo lista todas).
    const linhas = LINHAS_ERRO.filter((l) => s[l.chave]?.v.some((v) => v > 0));
    const ts = linhas.flatMap((l) => { const t = s[l.chave]!.t; return [t[0], t[t.length - 1]]; });
    const comDia = ts.length > 0 && Math.max(...ts) - Math.min(...ts) > 20 * 3600e3;
    const pico = linhas.reduce((m, l) => s[l.chave]!.v.reduce((a, v) => Math.max(a, v), m), 0);
    const topo = niceCeil(Math.max(4, pico * 1.05));
    const passo = niceStep(topo / 4);
    const b = base(k, comDia, fmtPacotes, 0, topo, Math.abs(topo / passo - Math.round(topo / passo)) < 1e-6 ? passo : undefined);
    return {
      ...b,
      tooltip: {
        ...b.tooltip,
        formatter: (ps: any[]) => !ps?.length ? '' : `<div style="font-weight:600;margin-bottom:2px">${new Date(ps[0].value[0]).toLocaleString('pt-BR')}</div>` + ps.map((p) =>
          `<div style="display:flex;justify-content:space-between;gap:16px;margin-top:3px"><span>${marca(p.color)}${p.seriesName}</span>
            <b style="font-variant-numeric:tabular-nums">${fmtPacotes(p.value[1] ?? undefined)} pacotes/s</b></div>`).join(''),
      },
      series: linhas.map((l) => ({
        name: l.nome, type: 'line', data: pares(s[l.chave]), showSymbol: false, symbol: 'circle', symbolSize: 5,
        lineStyle: { color: k[l.cor], width: 2, type: l.tracejada ? [5, 4] : 'solid' }, itemStyle: { color: k[l.cor] }, emphasis: { disabled: true },
        areaStyle: l.tracejada ? undefined : { color: k[l.cor], opacity: 0.12 },
      })),
    };
  }, [s, k]);
  const ref = useEcharts(opcoes, faixa, onFaixa);
  return <div ref={ref} style={{ width: '100%', height: altura }} role="img" aria-label="Pacotes com erro e descartados por segundo ao longo do tempo" />;
}

// ─────────────────────────────────────────────────────────────── potência

/** -40/-99 = sem luz (LOS) e -60 = lane fora: valores-sentinela, não medida.
 *  No gráfico viram lacuna — senão a escala desceria até -99. */
const semSentinela = (v: number): number | null => (v === -40 || v === -99 || v === -60 ? null : v);

export function GraficoPotencia({ rx, tx, cores: k, altura, faixa, onFaixa }: {
  rx?: Direcao; tx?: Direcao; cores: CoresGrafico; altura: number; faixa?: Faixa; onFaixa?: (f: Faixa) => void;
}) {
  const opcoes = React.useMemo<EChartsCoreOption>(() => {
    const dR = pares(rx?.serie, semSentinela), dT = pares(tx?.serie, semSentinela);
    const vals = [...dR, ...dT].map((p) => p[1]).filter((v): v is number => v != null);
    // Limiares do Rx (o que costuma alarmar) como linhas; os do Tx só se não houver Rx.
    const lim = rx?.al !== undefined ? rx : tx;
    const marcas = lim ? ([['al', 'alarm low', k.critico], ['wl', 'warn low', k.aviso], ['wh', 'warn high', k.aviso], ['ah', 'alarm high', k.critico]] as const)
      .filter(([c]) => lim[c] !== undefined)
      .map(([c, rot, cor]) => ({ yAxis: lim[c] as number, lineStyle: { color: cor, type: [6, 5], width: 1 }, label: { formatter: `${rot} ${(lim[c] as number).toFixed(1)}`, color: cor } })) : [];
    // A escala cobre os valores e os limiares de baixo (alarm/warn low); os de
    // cima só se estiverem perto, senão achatariam a curva.
    const todos = [...vals, ...marcas.map((m) => m.yAxis)];
    const min = todos.length ? Math.floor(Math.min(...todos) - 1) : undefined;
    const max = vals.length ? Math.ceil(Math.max(...vals, ...(lim?.wh !== undefined && lim.wh < Math.max(...vals) + 4 ? [lim.wh] : [])) + 1) : undefined;
    const ts = [...dR, ...dT].map((p) => p[0]);
    const comDia = ts.length > 1 && Math.max(...ts) - Math.min(...ts) > 20 * 3600e3;
    const linha = (nome: string, cor: string, dados: Array<[number, number | null]>, extra: object = {}) => ({
      name: nome, type: 'line', data: dados, showSymbol: false, connectNulls: false,
      lineStyle: { color: cor, width: 2 }, itemStyle: { color: cor }, emphasis: { disabled: true }, ...extra,
    });
    const b = base(k, comDia, (v: number) => `${v} dBm`, min, max);
    return {
      ...b,
      tooltip: {
        ...b.tooltip,
        formatter: (ps: any[]) => {
          if (!ps?.length) return '';
          const t = ps[0].value[0] as number;
          return `<div style="font-weight:600;margin-bottom:2px">${new Date(t).toLocaleString('pt-BR')}</div>` + ps.map((p) =>
            `<div style="display:flex;justify-content:space-between;gap:16px;margin-top:3px"><span>${marca(p.color)}${p.seriesName}</span>
              <b>${p.value[1] == null ? 'sem luz / sem medida' : (p.value[1] as number).toFixed(2).replace('.', ',') + ' dBm'}</b></div>`).join('');
        },
      },
      series: [
        linha('Rx (recebida)', k.saida, dR, marcas.length ? {
          markLine: { silent: true, symbol: 'none', label: { position: 'insideEndTop', fontSize: 11 }, data: marcas },
        } : {}),
        linha('Tx (enviada)', k.entrada, dT),
      ],
    };
  }, [rx, tx, k]);
  const ref = useEcharts(opcoes, faixa, onFaixa);
  return <div ref={ref} style={{ width: '100%', height: altura }} role="img" aria-label="Potência óptica recebida e enviada ao longo do tempo" />;
}
