// utils/consultasDoPainel.ts — lê e troca as consultas do próprio painel.
//
// O Grafana não dá a um painel um caminho oficial para alterar as próprias
// consultas: o painel recebe os dados prontos. O que existe é o objeto interno
// do dashboard (window.__grafanaSceneContext, Grafana 11+), em que cada painel
// guarda quem busca os dados dele, com a lista de consultas.
//
// Por ser interno, pode mudar de forma numa versão futura. Por isso tudo aqui
// devolve null quando não acha exatamente o que espera — e quem usa esconde os
// botões e fica só com o copiar-e-colar, que não depende de nada disto.

import { DataFrame } from '@grafana/data';
import { NetworkTopology } from '../types';
import { medidasAmbiguas, MetricBinding, seriesDoBinding, stableMatch } from './dataBinding';
import { bindingsComLugar, FiltroDaConsulta } from './filtroExato';

/** O filtro que estava na consulta antes do exato, para poder voltar. */
export interface FiltroGuardado {
  host: string;
  item: string;
  /** O "Show disabled items" da consulta. Ausente = guardado por uma versão que
   *  não mexia nele: ao voltar, fica como está. */
  desabilitados?: boolean;
}
export type FiltroLargo = Record<string, FiltroGuardado>;

interface Buscador {
  state: { queries: any[]; data?: { state?: string; series?: DataFrame[]; request?: { targets?: any[] } } };
  setState: (s: { queries: any[] }) => void;
  runQueries: () => void;
}

/** Quem busca os dados do painel `panelId`, ou null. */
function buscadorDoPainel(panelId: number): Buscador | null {
  try {
    const cena = (window as any).__grafanaSceneContext;
    if (!cena?.state) return null;
    const chave = `panel-${panelId}`;
    let painel: any = null;
    const anda = (o: any, prof: number) => {
      if (painel || !o || prof > 12) return;
      if (o.state?.key === chave && o.state?.pluginId) {
        painel = o;
        return;
      }
      if (typeof o.forEachChild === 'function') o.forEachChild((f: any) => anda(f, prof + 1));
    };
    anda(cena, 0);
    // Os dados do painel passam por camadas (transformações) até chegar em
    // quem tem as consultas
    let d = painel?.state?.$data;
    for (let i = 0; d && i < 5; i++) {
      if (Array.isArray(d.state?.queries) && typeof d.setState === 'function' && typeof d.runQueries === 'function') return d;
      d = d.state?.$data;
    }
    return null;
  } catch {
    return null;
  }
}

/** Consulta de métricas do Zabbix: tem os campos Host e Item com filtro. */
const temHostEItem = (q: any) => typeof q?.host?.filter === 'string' && typeof q?.item?.filter === 'string';

/** Dá para trocar o filtro deste painel sozinho? */
export function podeTrocarConsultas(panelId: number): boolean {
  return !!buscadorDoPainel(panelId)?.state.queries.some(temHostEItem);
}

const guardado = (q: any): FiltroGuardado => ({
  host: q.host.filter,
  item: q.item.filter,
  desabilitados: !!q.options?.showDisabledItems,
});

function troca(b: Buscador, novo: (q: any) => FiltroGuardado | undefined): FiltroLargo | null {
  const anteriores: FiltroLargo = {};
  const queries = b.state.queries.map((q) => {
    const f = temHostEItem(q) ? novo(q) : undefined;
    if (!f) return q;
    const antes = guardado(q);
    const desabilitados = f.desabilitados ?? antes.desabilitados;
    if (f.host === antes.host && f.item === antes.item && desabilitados === antes.desabilitados) return q;
    anteriores[q.refId] = antes;
    return {
      ...q,
      host: { ...q.host, filter: f.host },
      item: { ...q.item, filter: f.item },
      options: { ...q.options, showDisabledItems: desabilitados },
    };
  });
  if (Object.keys(anteriores).length === 0) return anteriores;
  try {
    b.setState({ queries });
    b.runQueries();
  } catch {
    return null;
  }
  return anteriores;
}

export type ResultadoDaTroca =
  /** O acesso interno do Grafana não está lá */
  | { tipo: 'sem-acesso' }
  /** As consultas já estavam assim */
  | { tipo: 'igual' }
  /** Aplicado, e tudo que o mapa mostrava continua chegando. `mudaram`: textos
   *  genéricos ("ping") que passaram a usar outra das medidas com que casam */
  | { tipo: 'ok'; anteriores: FiltroLargo; mudaram: string[] }
  /** Algo sumiu (ou nada respondeu: lista vazia) e o filtro anterior voltou */
  | { tipo: 'voltou'; lista: string[] };

const espera = (ms: number) => new Promise((ok) => setTimeout(ok, ms));

/** Põe o filtro exato nas consultas e confere, com os dados que chegam, que cada
 *  binding continua na mesma medida de antes. Se alguma sumir, desfaz.
 *
 *  Liga também o "Show disabled items": o Zabbix desabilita o item da interface
 *  que some do roteador, e sem isso o link que voltou ficava fora do mapa até a
 *  lista de itens do datasource vencer (1 hora). */
export async function aplicarConferindo(
  panelId: number, consultas: FiltroDaConsulta[], topo: NetworkTopology,
  { folgaMs = 8000, limiteMs = 45000 }: { folgaMs?: number; limiteMs?: number } = {}
): Promise<ResultadoDaTroca> {
  const b = buscadorDoPainel(panelId);
  if (!b) return { tipo: 'sem-acesso' };

  // Host + item, sem a consulta: a mesma medida pode vir por outra
  const medidas = (series: DataFrame[], x: MetricBinding) => seriesDoBinding(series, x).map((u) => (u.item ? `${u.host}|${u.item}` : u.id));
  const seriesAntes = b.state.data?.series ?? [];
  const esperados = bindingsComLugar(topo)
    .map((x) => ({ ...x, medida: medidas(seriesAntes, x.binding).pop(), generico: medidasAmbiguas(seriesAntes, x.binding) > 0 }))
    .filter((x) => x.medida !== undefined);

  const anteriores = troca(b, (q) => {
    const c = consultas.find((x) => x.refId === q.refId);
    return c?.host ? { host: c.host, item: c.item, desabilitados: true } : undefined;
  });
  if (!anteriores) return { tipo: 'sem-acesso' };
  const trocadas = Object.keys(anteriores);
  if (trocadas.length === 0) return { tipo: 'igual' };

  // Resposta desta troca, e não uma que já estava a caminho com o filtro antigo
  const daTroca = (alvos: any[] | undefined) =>
    !alvos || trocadas.every((refId) => alvos.find((q) => q.refId === refId)?.item?.filter === consultas.find((c) => c.refId === refId)!.item);
  const inicio = Date.now();
  let desde = 0;
  let faltam: string[] = [];
  while (Date.now() - inicio < limiteMs) {
    await espera(100);
    const d = b.state.data;
    if (d?.state !== 'Done' || d.series === seriesAntes || !daTroca(d.request?.targets)) continue;
    const series = d.series ?? [];
    const outra = series.length ? esperados.filter((x) => !medidas(series, x.binding).includes(x.medida!)) : [];
    // Um texto genérico usa a primeira medida que chega, e a ordem não é garantida:
    // trocar de medida não é perder dado, mas quem monta precisa saber
    const mudaram = outra.filter((x) => x.generico && medidas(series, x.binding).length > 0);
    faltam = outra.filter((x) => !mudaram.includes(x)).map((x) => x.lugar);
    if (series.length && !faltam.length) {
      return { tipo: 'ok', anteriores, mudaram: mudaram.map((x) => `${x.lugar}: ${stableMatch(x.binding.match)}`) };
    }
    // O Grafana entrega quadros vazios ou parciais já como "Done" antes dos
    // completos: só vale como falta o que continuar faltando
    desde ||= Date.now();
    if (series.length && Date.now() - desde > folgaMs) break;
  }
  troca(b, (q) => anteriores[q.refId]);
  return { tipo: 'voltou', lista: Array.from(new Set(faltam)) };
}

/** Devolve às consultas o filtro guardado. false se não deu para trocar. */
export function voltarFiltroLargo(panelId: number, largo: FiltroLargo): boolean {
  const b = buscadorDoPainel(panelId);
  return !!b && troca(b, (q) => largo[q.refId]) !== null;
}
