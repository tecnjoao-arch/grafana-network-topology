// utils/historicoInterno.ts — a janela longa de UMA interface no dashboard logado, para o modal do link.
//
// Faz o mesmo pedido da busca do cartão (cartao/utils/historico.ts: a query de tráfego do painel como molde,
// só o host e o item trocados, média e pico em dois pedidos), com UMA diferença: a resolução.
//
// O cartão pede sempre até 1000 pontos. Num ano isso dá blocos de 12 h, e o datasource junta as 12 tendências
// horárias de cada bloco numa média — a de dia com a de madrugada. O pico das tardes some: numa interface de 100G,
// a linha do ano chegava a 21 Gb/s e o Zabbix (média de cada hora) mostrava 34 Gb/s.
//
// Aqui o ponto nunca é maior que 1 hora, a tendência que o Zabbix guarda: num ano são ~8760 pontos por
// sentido, que o ECharts desenha sem esforço e o datasource devolve em ~2 s. Até 10 mil pontos; acima disso
// (mais de ~14 meses) os blocos crescem para 2 h.

import { dateTime, DataFrame, DataQueryRequest, DataQueryResponse } from '@grafana/data';
import { getDataSourceSrv } from '@grafana/runtime';
import { extrairLinks } from '../cartao/utils/dados';
import {
  alvoDeTrafego, alvoDoLink, alvoDoPico, HistoricoLongo, intervaloRedondo, PeriodoHistorico, pontasDoPeriodo,
} from '../cartao/utils/historico';
import type { Link } from '../cartao/types';
import { extrairErros, FILTRO_ERROS, SeriesErros } from './errosInterface';

const HORA = 3600_000;

/** Quantos pontos pedir e de quanto em quanto: no mínimo 1000 pontos (janelas curtas continuam como no
 *  cartão), no máximo 1 ponto por hora até 10 mil pontos. */
export function resolucao(periodoMs: number): { pontos: number; intervalMs: number } {
  const pontos = Math.min(10_000, Math.max(1000, Math.ceil(periodoMs / HORA)));
  return { pontos, intervalMs: intervaloRedondo(periodoMs, pontos) };
}

/** Promise ou Observable: o DataSourceApi.query pode devolver os dois. */
function ultimaResposta(r: unknown): Promise<DataQueryResponse> {
  const obs = r as { subscribe?: Function };
  if (typeof obs?.subscribe !== 'function') return Promise.resolve(r as DataQueryResponse);
  return new Promise((ok, falha) => {
    let ultima: DataQueryResponse | undefined;
    obs.subscribe!({
      next: (v: DataQueryResponse) => { ultima = v; },
      error: falha,
      complete: () => (ultima ? ok(ultima) : falha(new Error('o datasource não respondeu nada'))),
    });
  });
}

type Alvo = Parameters<typeof alvoDoLink>[0];

/** O que as duas buscas (tráfego e erros) têm em comum: o alvo só desta interface e como pedir. */
async function preparaBusca(
  pedido: DataQueryRequest | undefined, link: Link, periodo: PeriodoHistorico, fimDoDashboard: number, refId?: string
) {
  const alvos = (pedido?.targets ?? []) as unknown as Alvo[];
  const molde = (refId ? alvos.find((a) => a.refId === refId && !a.hide) : undefined) ?? alvoDeTrafego(alvos);
  if (!molde) throw new Error('não achei a query de tráfego do painel (a que busca "Interface ...")');
  const [inicio, fim] = pontasDoPeriodo(periodo, fimDoDashboard);
  if (!(fim > inicio)) throw new Error('o período termina antes de começar');

  const { pontos, intervalMs } = resolucao(fim - inicio);
  const de = dateTime(inicio);
  const ate = dateTime(fim);
  const alvo = alvoDoLink(molde, link.host, link.iface);
  const ds = await getDataSourceSrv().get(molde.datasource as never);

  const pede = async (t: Alvo, sufixo: string): Promise<DataFrame[]> => {
    const req = {
      // requestId distinto por pedido: o backendSrv cancela o que estiver em andamento com o mesmo id.
      requestId: `topologia-historico-${Date.now()}-${sufixo}`,
      interval: `${Math.round(intervalMs / 1000)}s`,
      intervalMs,
      maxDataPoints: pontos,
      range: { from: de, to: ate, raw: { from: de, to: ate } },
      rangeRaw: { from: de, to: ate },
      scopedVars: pedido?.scopedVars ?? {},
      targets: [t],
      timezone: pedido?.timezone ?? 'browser',
      app: 'dashboard',
      startTime: Date.now(),
    } as unknown as DataQueryRequest;
    const resp = await ultimaResposta(ds.query(req));
    if (resp.errors?.length || resp.error) {
      const e = resp.errors?.[0] ?? resp.error;
      throw new Error(e?.message || 'o datasource devolveu erro');
    }
    return (resp.data ?? []) as DataFrame[];
  };
  return { alvo, pede };
}

export async function buscarHistoricoInterno(
  pedido: DataQueryRequest | undefined, link: Link, periodo: PeriodoHistorico, fimDoDashboard: number, refId?: string
): Promise<HistoricoLongo> {
  const { alvo, pede: pedeQuadros } = await preparaBusca(pedido, link, periodo, fimDoDashboard, refId);
  const pede = async (t: Alvo, sufixo: string) => {
    const achado = extrairLinks(await pedeQuadros(t, sufixo))
      .find((l) => l.iface === link.iface && (!l.host || !link.host || l.host === link.host));
    return { rx: achado?.historico?.rx, tx: achado?.historico?.tx };
  };

  const [media, pico] = await Promise.all([
    pede(alvo, 'media'),
    pede(alvoDoPico(alvo), 'pico').catch(() => undefined),
  ]);
  return { ...media, pico: pico && (pico.rx || pico.tx) ? pico : undefined };
}

/** Erros e descartes da interface numa janela longa. Um pedido só, pelo MAIOR valor de cada bloco: a média de uma
 *  hora esconderia o minuto em que a interface descartou pacotes, que é o que se procura aqui. */
export async function buscarErrosInterno(
  pedido: DataQueryRequest | undefined, link: Link, periodo: PeriodoHistorico, fimDoDashboard: number, refId?: string
): Promise<SeriesErros> {
  const { alvo, pede } = await preparaBusca(pedido, link, periodo, fimDoDashboard, refId);
  const nome = link.iface.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const item = { ...(alvo.item ?? {}), filter: `/^Interface ${nome}\\s*\\(.*\\): ${FILTRO_ERROS}$/` };
  return extrairErros(await pede(alvoDoPico({ ...alvo, item }), 'erros'), link.host, link.iface);
}
