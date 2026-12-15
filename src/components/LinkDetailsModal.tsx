// components/LinkDetailsModal.tsx — o modal de UMA interface, ao clicar num card ou numa linha do mapa.
//
// v0.5 (13/12/2026): refeito no padrão visual CBPF, juntando o melhor das duas versões que existiam:
//   • do modal antigo deste plugin: estado decidido pelo MAPA (ping, os dois lados, coleta parada) e o porquê
//     dele, números atuais grandes, uso da capacidade, selo DCO, IPs inteiros para copiar, óptica pelos
//     bindings (a fibra coerente chama a porta de "Optics0/0/0/N" e o cartão não casa sozinho);
//   • do cartão do plugin "Links das Instituições" (src/cartao, cópia fiel — só LIDO daqui): janelas 24h/2d/7d e
//     outro período buscadas sob demanda só desta interface, pico de cada bloco, Atual/Média/Máx como no MRTG,
//     amostragem, régua da potência com os limiares do transceiver, inventário do SFP, ponta remota e
//     erros/descartes.
// Gráficos em ECharts (detalhes/Graficos.tsx): arrastar aproxima, duplo clique volta, dica em pt-BR presa no
// gráfico. Nada sai do quadro: o quadro corta (overflow hidden), todo texto que cresce quebra linha, o "outro
// período" abre DENTRO do modal (o seletor do Grafana abria um menu fora dele).
// Modo público: só tráfego (sem interface, IP, descrição, erros e óptica) — ver semDadosPrivados/paraCartao.

import React from 'react';
import { createPortal } from 'react-dom';
import { DataFrame, DataQueryRequest } from '@grafana/data';
import { useTheme2 } from '@grafana/ui';
import { LinkEdgeData, LinkStatus, MetricBinding, ModuleInfo, OpticKey } from '../types';
import { formatBitsPerSec, formatCapacidade, splitIps, canonicalizeIpv6 } from '../utils/format';
import { resolveBindingSeries, resolveBindingDetailed, resolveBindingIdentity } from '../utils/dataBinding';
import { paletteFor } from '../utils/theme';
import { acharLink, extrairLinks, soIps } from '../cartao/utils/dados';
import { buscarErrosInterno, buscarHistoricoInterno } from '../utils/historicoInterno';
import { extrairErros, faltando, fmtPacotes, ITENS_ERRO, SeriesErros, ultimaOcorrencia, ultimoValor } from '../utils/errosInterface';
import type { HistoricoLongo, PeriodoHistorico } from '../cartao/utils/historico';
import { buscarHistoricoPublico, noDashboardPublico } from '../utils/historicoPublico';
import * as O from '../cartao/utils/optica';
import { classificaSemDom, Direcao, Optica as OpticaCartao } from '../cartao/utils/optica';
import { fmtDesde } from '../cartao/utils/format';
import { amostragemDe, fmtAmostragem, picoAcrescenta, resumo } from '../cartao/utils/serie';
import type { Amostras, Estado as EstadoCartao, Link as LinkCartao } from '../cartao/types';
import { CoresGrafico, Faixa, GraficoErros, GraficoPotencia, GraficoTrafego, LINHAS_ERRO } from './detalhes/Graficos';

/** A função que busca uma janela longa de UMA interface (a mesma forma da do cartão). */
type BuscaHistorico = (l: LinkCartao, p: PeriodoHistorico) => Promise<HistoricoLongo>;

interface Props {
  edgeId: string;
  data: LinkEdgeData;
  sourceLabel: string;
  targetLabel: string;
  /** Séries das queries do painel — usadas pro gráfico histórico */
  series?: DataFrame[];
  /** Pedido da última consulta do painel: as janelas longas do cartão usam
   *  uma query dele como molde (mesmo datasource, grupo e opções). */
  request?: DataQueryRequest;
  /** Fim da janela do dashboard (ms): o "agora" do cartão e onde terminam as
   *  janelas 24h/2d/7d. */
  fimDaJanela?: number;
  /** Foco numa interface específica (clique num card). Ausente = visão geral. */
  focusSide?: 'source' | 'target';
  /** Modo público (internet): só o tráfego — ver semDadosPrivados. */
  publico?: boolean;
  onClose: () => void;
}


/** Dados consolidados de um lado (interface) do link. */
interface SideInfo {
  label: string;
  iface?: string;
  ip?: string;
  inbound?: number;
  outbound?: number;
  errors?: number;
  domTemp?: number;
  domVolt?: number;
  domBias?: number;
  domTx?: number;
  domRx?: number;
  optics?: Partial<Record<OpticKey, number>>;
  module?: ModuleInfo;
  inboundBinding?: MetricBinding;
  outboundBinding?: MetricBinding;
  /** Potência Tx/Rx deste lado — o histórico do gráfico de potência quando o
   *  cartão não acha a óptica sozinho (ver opticaDosBindings). */
  domTxBinding?: MetricBinding;
  domRxBinding?: MetricBinding;
  /** Só os bindings DESTE lado, sem espelho: tráfego in, tráfego out,
   *  status, erros. É por eles que o cartão descobre qual interface (host +
   *  nome) mostrar — o espelho apontaria pra interface do roteador vizinho,
   *  e Gi0/0/0/11 existe em todo NCS540. */
  own: Array<MetricBinding | undefined>;
}

function getSide(data: LinkEdgeData, which: 'source' | 'target', label: string): SideInfo {
  if (which === 'source') {
    return {
      own: [data.sourceTrafficUpBinding, data.sourceTrafficDownBinding, data.sourceStatusBinding, data.sourceErrorBinding],
      label,
      iface: data.sourceInterface,
      ip: data.sourceIp,
      inbound: data.sourceTrafficUp ?? data.trafficUp,
      outbound: data.sourceTrafficDown ?? data.trafficDown,
      errors: data.sourceErrors,
      domTemp: data.sourceDomTemp,
      domVolt: data.sourceDomVolt,
      domBias: data.sourceDomBias,
      domTx: data.sourceDomTxPower,
      domRx: data.sourceDomRxPower,
      optics: data.sourceOpticThresholds,
      module: data.sourceModuleInfo,
      domTxBinding: data.sourceDomTxPowerBinding,
      domRxBinding: data.sourceDomRxPowerBinding,
      // Fallback espelhado: num link p2p, o inbound de A é o outbound de B.
      // Permite gráfico mesmo quando só um dos lados tem binding configurado.
      inboundBinding: data.sourceTrafficUpBinding ?? data.trafficUpBinding ?? data.targetTrafficDownBinding,
      outboundBinding: data.sourceTrafficDownBinding ?? data.trafficDownBinding ?? data.targetTrafficUpBinding,
    };
  }
  return {
    own: [data.targetTrafficUpBinding, data.targetTrafficDownBinding, data.targetStatusBinding, data.targetErrorBinding],
    label,
    iface: data.targetInterface,
    ip: data.targetIp,
    inbound: data.targetTrafficUp ?? data.trafficDown,
    outbound: data.targetTrafficDown ?? data.trafficUp,
    errors: data.targetErrors,
    domTemp: data.targetDomTemp,
    domVolt: data.targetDomVolt,
    domBias: data.targetDomBias,
    domTx: data.targetDomTxPower,
    domRx: data.targetDomRxPower,
    optics: data.targetOpticThresholds,
    module: data.targetModuleInfo,
    domTxBinding: data.targetDomTxPowerBinding,
    domRxBinding: data.targetDomRxPowerBinding,
    inboundBinding: data.targetTrafficUpBinding ?? data.trafficDownBinding ?? data.sourceTrafficDownBinding,
    outboundBinding: data.targetTrafficDownBinding ?? data.trafficUpBinding ?? data.sourceTrafficUpBinding,
  };
}

/** Modo público: o lado sem interface, IP, óptica, módulo nem erros — o card
 *  público também não mostra. Fica o tráfego, que é o que a página da
 *  instituição publica. */
function semDadosPrivados(s: SideInfo): SideInfo {
  return {
    ...s, iface: undefined, ip: undefined, errors: undefined,
    domTemp: undefined, domVolt: undefined, domBias: undefined, domTx: undefined, domRx: undefined,
    optics: undefined, module: undefined, domTxBinding: undefined, domRxBinding: undefined,
  };
}

/** A interface deste lado no modelo do cartão, achada pela série que os
 *  bindings do lado medem. Devolve também o refId da query de tráfego: é o
 *  molde das janelas longas. */
function cartaoDoLado(series: DataFrame[], links: LinkCartao[], side: SideInfo): { link?: LinkCartao; refId?: string } {
  const ids = side.own.map((b) => resolveBindingIdentity(series, b));
  const refId = (ids[0] ?? ids[1])?.refId || undefined;
  for (const id of ids) {
    if (!id) continue;
    for (const nome of id.names) {
      // Sem "HOST: " no nome (query de um host só), o host vem do label —
      // senão uma interface repetida em dois roteadores não casaria.
      const link = acharLink(links, { serie: nome })
        ?? (id.host ? acharLink(links, { serie: nome, host: id.host }) : undefined);
      if (link) return { link, refId };
    }
  }
  return { refId };
}

/** O estado que o cartão mostra. Quem decide é o mapa: ele já pesa o ping
 *  do equipamento, o operStatus dos DOIS lados, coleta parada e datasource
 *  fora — o cartão só lê o último operStatus desta interface, sem olhar se o
 *  valor é velho. A única exceção é o contrário: o cartão leu esta interface
 *  DOWN e o mapa diz up (lado sem binding de status, ou a regra '>0' lendo
 *  2 como up). Esconder uma queda medida é o erro que não pode acontecer. */
function estadoNoCartao(mapa: LinkStatus, proprio: EstadoCartao): EstadoCartao {
  if (mapa === 'down') return 'down';
  if (mapa === 'unknown') return 'unknown';
  return proprio === 'down' ? 'down' : 'up';
}

/** A óptica do cartão montada com os bindings DESTE lado — os mesmos que o
 *  card da linha mostra. O cartão acha a óptica sozinho pelo nome do item
 *  ("FourHundredGigE0/0/0/0 [desc] - Rx Power MIN (dBm)"), mas na fibra
 *  coerente (DCO) o Zabbix chama a porta pelo controlador, "Optics0/0/0/0", e
 *  ele não casa: o card mostrava a potência e o cartão não. Fica sem lanes e
 *  status do sensor (não há binding pra eles); limiares, módulo e Temp/Vcc/Bias
 *  vêm se estiverem ligados. */
function opticaDosBindings(side: SideInfo, series: DataFrame[]): OpticaCartao | undefined {
  if (side.domTx === undefined && side.domRx === undefined) return undefined;
  const historico = (b?: MetricBinding): Amostras | undefined => {
    const s = resolveBindingSeries(series, b);
    return s ? { t: s.times, v: s.values } : undefined;
  };
  const lim = side.optics ?? {};
  const direcao = (power: number | undefined, b: MetricBinding | undefined, l: Pick<Direcao, 'al' | 'wl' | 'wh' | 'ah'>): Direcao | undefined =>
    power === undefined ? undefined : { power, serie: historico(b), ...l };
  const aux: OpticaCartao['aux'] = {};
  if (side.domTemp !== undefined) aux.Temperature = { value: side.domTemp };
  if (side.domVolt !== undefined) aux.Voltage = { value: side.domVolt };
  if (side.domBias !== undefined) aux.Current = { value: side.domBias };
  const o: OpticaCartao = {
    porta: side.iface ?? '',
    alias: '',
    rx: direcao(side.domRx, side.domRxBinding, { al: lim.rxAlarmLow, wl: lim.rxWarnLow, wh: lim.rxWarnHigh, ah: lim.rxAlarmHigh }),
    tx: direcao(side.domTx, side.domTxBinding, { al: lim.txAlarmLow, wl: lim.txWarnLow, wh: lim.txWarnHigh, ah: lim.txAlarmHigh }),
    aux,
    inv: { modelo: side.module?.model, serial: side.module?.serial, midia: side.module?.mediaType },
  };
  // Módulo sem DOM (cobre, sensor zerado) não vira alarme de LOS — a mesma
  // regra que o cartão aplica à óptica que ele mesmo acha.
  o.semDom = classificaSemDom(o);
  return o;
}

/** Modo público: a description do link tem rota da fibra, par de fibras e
 *  distância ("via ROTA_X 53,54") — fora, com o que o cartão deduz dela.
 *  Fica o tipo. */
function aliasPublico(a: LinkCartao['alias']): LinkCartao['alias'] {
  return {
    ...a, anel: '', ramal: '', radial: '', arco: '', via: '', op: '', vlan: '', pop: '',
    link: '', eqp: '', porta: '', id: '', obs: '',
  };
}

/** O Link do cartão corrigido com o que o mapa sabe e o cartão não. */
function paraCartao(l: LinkCartao, mapa: LinkStatus, series: DataFrame[], side: SideInfo, publico = false): LinkCartao {
  const estado = estadoNoCartao(mapa, l.estado);
  // Tráfego com a última amostra velha: o mapa zera (link sem coleta não pode
  // parecer passando tráfego), o cartão mostraria o último valor. Vale o do
  // mapa, pro uso % não contradizer o card da linha.
  const velho = (b?: MetricBinding) => !!b && resolveBindingDetailed(series, b).state === 'stale';
  // IP: o do próprio cartão (item "Endereço IP" no formato dele) ou, se ele
  // não achou, o do binding de IP deste lado — o que a visão antiga mostrava.
  // Sempre na forma canônica (o Zabbix manda "2001:db8::9606:0:0:0:14").
  const ips = (l.ip?.length ? l.ip : soIps(side.ip)).map(canonicalizeIpv6);
  return {
    ...l,
    estado,
    // "Desde quando" é do estado que o cartão calculou. Trocado o estado, a
    // data seria de outro ("DOWN há 3 dias" de um link que estava UP há 3 dias).
    estadoDesde: estado === l.estado ? l.estadoDesde : undefined,
    rx: velho(side.own[0]) ? 0 : l.rx,
    tx: velho(side.own[1]) ? 0 : l.tx,
    ip: ips.length && !publico ? ips : undefined,
    optica: publico ? undefined : l.optica ?? opticaDosBindings(side, series),
    // O papel do link na description (PRIMARIO/SECUNDARIO) saía solto ao lado
    // do UP, sem dizer de quê — o usuário pediu pra tirar, nos dois modos.
    alias: { ...l.alias, papel: '' },
    ...(publico ? {
      // Nome da interface e do roteador (modelo e local do equipamento) fora,
      // como no card da linha: o título do modal já diz qual ponta é. A busca
      // das janelas longas usa o link original — ver buscarPublico.
      iface: '', host: '',
      descricao: '', alias: { ...aliasPublico(l.alias), papel: '' },
      errosIn: 0, errosOut: 0, descartesIn: 0, descartesOut: 0, // o card público também não mostra
    } : {}),
  };
}

// ═══════════════════════════════════════════════════════════════ visual CBPF

/** Paleta T da LIB CBPF 2.1 (contraste AA nos dois temas) — a mesma dos dashboards do padrão. */
function coresCbpf(escuro: boolean) {
  return escuro
    ? { text: '#e6edf3', muted: '#9aa4b2', card: 'rgba(255,255,255,.035)', card2: 'rgba(255,255,255,.06)', border: 'rgba(255,255,255,.12)',
      track: 'rgba(255,255,255,.09)', ok: '#3fb950', warn: '#d29922', crit: '#f85149', na: '#8b949e', mnt: '#a371f7', acc: '#58a6ff' }
    : { text: '#1f2328', muted: '#57606a', card: '#f6f8fa', card2: '#eef1f4', border: '#d0d7de',
      track: '#e6e9ed', ok: '#1a7f37', warn: '#9a6700', crit: '#cf222e', na: '#6e7781', mnt: '#8250df', acc: '#0969da' };
}
type Cores = ReturnType<typeof coresCbpf>;
type K = 'ok' | 'warn' | 'crit' | 'na' | 'mnt';

const tint = (hex: string, a: number) => {
  const n = parseInt(hex.replace('#', ''), 16);
  return `rgba(${n >> 16},${(n >> 8) & 255},${n & 255},${a})`;
};

/** O estado do mapa nos estados padronizados (sempre ícone + texto, nunca só cor). */
const ESTADO: Record<LinkStatus, { k: K; txt: string }> = {
  up: { k: 'ok', txt: 'NO AR' }, warning: { k: 'warn', txt: 'ATENÇÃO' }, down: { k: 'crit', txt: 'FORA' }, unknown: { k: 'na', txt: 'SEM DADOS' },
};
const NIVEL_OPTICO: Record<O.NivelOptico, K> = { ok: 'ok', warn: 'warn', alarm: 'crit', los: 'mnt', nodata: 'na' };

const Icone: React.FC<{ k: K; s?: number }> = ({ k, s = 14 }) => (
  <svg width={s} height={s} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={3} strokeLinecap="round" strokeLinejoin="round" aria-hidden="true" style={{ flex: 'none' }}>
    {k === 'ok' ? <path d="M5 12.5l4.5 4.5L19 7.5" /> : k === 'crit' ? <path d="M6.5 6.5l11 11M17.5 6.5l-11 11" />
      : k === 'warn' ? <path d="M12 6v8M12 18.5v.5" /> : k === 'mnt' ? <path d="M12 6v8M12 18.5v.5" /> : <path d="M6 12h12" />}
  </svg>
);

const Pilula: React.FC<{ cor: string; children: React.ReactNode; title?: string; k?: K }> = ({ cor, children, title, k }) => (
  <span title={title} style={{
    display: 'inline-flex', alignItems: 'center', gap: 5, padding: '3px 9px', borderRadius: 999, fontSize: 11.5, fontWeight: 700,
    letterSpacing: '.04em', color: cor, background: tint(cor, 0.13), border: `1px solid ${tint(cor, 0.45)}`, whiteSpace: 'nowrap', maxWidth: '100%',
  }}>
    {k && <Icone k={k} s={12} />}{children}
  </span>
);

const Rotulo: React.FC<{ C: Cores; children: React.ReactNode }> = ({ C, children }) => (
  <div style={{ fontSize: 11, fontWeight: 600, letterSpacing: '.08em', textTransform: 'uppercase', color: C.muted }}>{children}</div>
);

const Kpi: React.FC<{ C: Cores; rotulo: string; valor: string; cor?: string; sub?: string; barra?: number; title?: string }> = ({ C, rotulo, valor, cor, sub, barra, title }) => (
  <div title={title} style={{ background: C.card, border: `1px solid ${C.border}`, borderRadius: 12, padding: '10px 14px', minWidth: 0 }}>
    <Rotulo C={C}>{rotulo}</Rotulo>
    <div style={{ marginTop: 4, fontSize: 'clamp(18px, 4.6vw, 22px)', fontWeight: 800, lineHeight: 1.2, color: cor ?? C.text, fontVariantNumeric: 'tabular-nums', overflowWrap: 'anywhere' }}>{valor}</div>
    {barra !== undefined && (
      <div style={{ height: 5, background: C.track, borderRadius: 3, marginTop: 7, overflow: 'hidden' }}>
        <div style={{ width: `${Math.max(0, Math.min(100, barra))}%`, height: '100%', background: cor ?? C.acc, borderRadius: 3 }} />
      </div>
    )}
    {sub && <div style={{ marginTop: 5, fontSize: 11.5, color: C.muted, overflowWrap: 'anywhere' }}>{sub}</div>}
  </div>
);

/** Botões de escolha (Tráfego|Potência, janelas). Quebram linha se faltar largura: nunca saem do quadro. */
function Segmentos<V extends string>({ C, opcoes, valor, onChange, rotulo }: {
  C: Cores; opcoes: Array<{ label: string; value: V; title?: string }>; valor: V; onChange: (v: V) => void; rotulo: string;
}) {
  return (
    <div role="radiogroup" aria-label={rotulo} style={{ display: 'inline-flex', flexWrap: 'wrap', gap: 2, padding: 2, borderRadius: 9, background: C.card2, border: `1px solid ${C.border}`, maxWidth: '100%' }}>
      {opcoes.map((o) => {
        const ativo = o.value === valor;
        return (
          <button key={o.value} type="button" role="radio" aria-checked={ativo} title={o.title} onClick={() => onChange(o.value)} style={{
            padding: '4px 11px', fontSize: 12, fontWeight: 600, borderRadius: 7, border: 'none', cursor: 'pointer', whiteSpace: 'nowrap',
            background: ativo ? tint(C.acc, 0.2) : 'transparent', color: ativo ? C.text : C.muted, boxShadow: ativo ? `inset 0 0 0 1px ${tint(C.acc, 0.55)}` : 'none',
          }}>{o.label}</button>
        );
      })}
    </div>
  );
}

// ═══════════════════════════════════════════════════════════════ texto do link (lido do cartão)

/** A descrição do link na forma mais útil (a mesma leitura do cartão: caminho interpretado + observação). */
function descricaoLink(l: LinkCartao): string {
  const a = l.alias;
  if (!a.padronizado) return [a.anel, l.descricao].filter(Boolean).join(' · ');
  return [a.anel, a.arco && 'Arco ' + a.arco, a.via && 'via ' + a.via, a.op && 'operadora ' + a.op, a.vlan && 'vlan ' + a.vlan, a.obs]
    .filter(Boolean).join(' · ');
}
/** Onde o cabo termina do outro lado, quando a description diz. */
function pontaRemota(l: LinkCartao): string {
  const { eqp, porta } = l.alias;
  return eqp && porta ? `${eqp} ${porta}` : eqp || porta || '';
}
/** Por que a capacidade está vazia — as duas causas pedem correções diferentes. */
function tituloCapac(speed?: number): string | undefined {
  if (speed) return undefined;
  if (speed === 0) return 'O item de Speed chegou com valor 0 — o agente SNMP está reportando ifHighSpeed=0 para esta interface.';
  return 'O item de Speed não chegou nesta janela. O Zabbix costuma gravar Speed só quando o valor muda; em janelas curtas não há amostra.';
}
function notaHerdada(l: LinkCartao): string | undefined {
  const h = l.opticaHerdada;
  if (!h) return undefined;
  const quem = h.outrosNoPainel === 0 ? '' : h.outrosNoPainel === 1 ? ' — compartilhada com mais 1 serviço deste painel'
    : ` — compartilhada com mais ${h.outrosNoPainel} serviços deste painel`;
  return `Óptica da porta física ${h.porta}${quem}. O estado é da fibra, não só deste serviço.`;
}

// ═══════════════════════════════════════════════════════════════ óptica

function Regua({ d, C }: { d: Direcao; C: Cores }) {
  const r = O.regua(d);
  if (!r) return <span style={{ fontSize: 11.5, color: C.muted }}>sem limiares do transceiver</span>;
  const rot = O.rotulosRegua(r);
  const ANCORA = { inicio: 'translateX(0)', meio: 'translateX(-50%)', fim: 'translateX(-100%)' } as const;
  const linha = (qual: 'acima' | 'abaixo') => (
    <div style={{ position: 'relative', height: 14 }}>
      {rot.filter((x) => x.linha === qual).map((x) => (
        <span key={x.valor + x.nivel} style={{ position: 'absolute', left: x.pct + '%', transform: ANCORA[x.alinha], fontSize: 10.5, lineHeight: '14px',
          color: C[NIVEL_OPTICO[x.nivel]], fontVariantNumeric: 'tabular-nums', whiteSpace: 'nowrap' }}>{x.valor.toFixed(1)}</span>
      ))}
    </div>
  );
  const dica = `Alarm low ${d.al?.toFixed(2)} · Warning low ${d.wl?.toFixed(2)} · Warning high ${d.wh?.toFixed(2)} · Alarm high ${d.ah?.toFixed(2)} dBm`;
  return (
    <div title={dica} style={{ minWidth: 0 }}>
      {linha('acima')}
      <div style={{ position: 'relative', height: 10, borderRadius: 5, overflow: 'hidden', background: C.track }}>
        {r.zonas.map((z, i) => (
          <div key={i} style={{ position: 'absolute', top: 0, bottom: 0, left: z.ini + '%', width: Math.max(0, z.fim - z.ini) + '%', background: C[NIVEL_OPTICO[z.nivel]], opacity: 0.4 }} />
        ))}
        {r.marcas.map((m, i) => <div key={i} style={{ position: 'absolute', top: 0, bottom: 0, left: m.pct + '%', width: 1, background: C.text, opacity: 0.4 }} />)}
        <div style={{ position: 'absolute', top: 0, bottom: 0, left: `calc(${r.agulha}% - 1.5px)`, width: 3, borderRadius: 2, background: C.text }} />
      </div>
      {linha('abaixo')}
    </div>
  );
}

const ROT_AUX: Record<string, string> = { Temperature: 'Temperatura', Voltage: 'Tensão (Vcc)', Current: 'Bias do laser' };

function BlocoOptica({ o, nota, C, estreito, recebendo }: { o: OpticaCartao; nota?: string; C: Cores; estreito: boolean; recebendo: boolean }) {
  // −40/−99 dBm nos DOIS sentidos (ou no Rx com tráfego entrando) não é falta de luz: é o transceiver que não
  // informa a potência. Com luz faltando não passaria tráfego. Só o Rx em −40 com o Tx bom e nada entrando é LOS.
  const sent = (v?: number) => v === -40 || v === -99;
  const semMedida = sent(o.rx?.power) && (sent(o.tx?.power) || recebendo);
  const inv = o.inv;
  const nome = inv.modelo || inv.descricao;
  const desc = inv.modelo && inv.descricao && inv.descricao !== inv.modelo ? inv.descricao : '';
  const dicaInv = [inv.hwrev && `HW rev ${inv.hwrev}`, inv.midia && `Mídia: ${inv.midia}`].filter(Boolean).join('\n') || undefined;
  return (
    <section style={{ background: C.card, border: `1px solid ${C.border}`, borderRadius: 12, padding: '12px 14px', minWidth: 0 }}>
      <div style={{ display: 'flex', flexWrap: 'wrap', alignItems: 'baseline', gap: '4px 12px' }}>
        <Rotulo C={C}>Óptica do transceiver</Rotulo>
        {(nome || inv.vendor || inv.serial) && (
          <span style={{ fontSize: 12, color: C.muted, overflowWrap: 'anywhere' }}>
            {nome && <b style={{ color: C.text }} title={dicaInv}>{nome}</b>}
            {desc && <> · {desc}</>}
            {inv.vendor && <> · {inv.vendor}</>}
            {inv.serial && <> · S/N <span style={{ userSelect: 'all', fontFamily: 'monospace', color: C.text }} title="Clique para selecionar">{inv.serial}</span></>}
          </span>
        )}
      </div>
      {nota && <div style={{ marginTop: 6, fontSize: 11.5, color: C.muted }}>{nota}</div>}
      {!o.semDom && semMedida ? (
        <div style={{ marginTop: 8, display: 'flex', flexWrap: 'wrap', gap: 8, alignItems: 'center', fontSize: 12.5, color: C.muted }}>
          <Pilula cor={C.na} k="na">SEM MEDIDA</Pilula>
          <span>O transceiver não informa a potência (manda {String(o.rx?.power).replace('-', '−')} dBm, o valor de “sem leitura”){recebendo ? ', e a interface está recebendo tráfego' : ''} — não é falta de luz.</span>
        </div>
      ) : o.semDom ? (
        <div style={{ marginTop: 8, display: 'flex', flexWrap: 'wrap', gap: 8, alignItems: 'center', fontSize: 12.5, color: C.muted }}>
          <Pilula cor={C.na} k="na">SEM DOM</Pilula>
          <span>{o.semDom === 'cobre' ? 'Transceptor de cobre/DAC — potência óptica não se aplica.'
            : 'O módulo não reporta sensores (Vcc, temperatura e bias em zero) — o LOS do sensor não é medida.'}</span>
        </div>
      ) : (
        <>
          {([['Rx', 'recebida', o.rx], ['Tx', 'enviada', o.tx]] as const).map(([rot, ext, d]) => {
            const e = O.estadoDirecao(d);
            const k = NIVEL_OPTICO[e.nivel];
            return (
              <div key={rot} style={{ marginTop: 10, display: 'grid', gridTemplateColumns: estreito ? 'auto 1fr auto' : '86px 112px auto 1fr', alignItems: 'center', gap: '4px 12px' }}>
                <span style={{ fontSize: 12.5, fontWeight: 700 }} title={`Potência ${ext}`}>{rot} <span style={{ fontWeight: 400, color: C.muted }}>{ext}</span></span>
                <span style={{ fontSize: 15, fontWeight: 800, color: C[k], fontVariantNumeric: 'tabular-nums', whiteSpace: 'nowrap' }}>{O.fmtPotencia(d?.power)}</span>
                <span><Pilula cor={C[k]} k={k}>{e.label}</Pilula></span>
                <div style={{ gridColumn: estreito ? '1 / -1' : undefined, minWidth: 0 }}>{d && <Regua d={d} C={C} />}</div>
                {d?.lanes !== undefined && d.lanes > 1 && (
                  <span style={{ gridColumn: '1 / -1', fontSize: 11.5, color: C.muted }} title="Lanes com sinal / diferença entre elas">
                    {d.lanes} lanes{d.spread !== undefined && ` · diferença de ${d.spread.toFixed(1)} dB entre elas`}
                  </span>
                )}
              </div>
            );
          })}
          <div style={{ marginTop: 10, display: 'flex', flexWrap: 'wrap', gap: 8 }}>
            {['Temperature', 'Voltage', 'Current'].map((tipo) => {
              const a = o.aux[tipo];
              if (!a || a.value === undefined) return null;
              const k = NIVEL_OPTICO[O.estadoAux(a)];
              return (
                <span key={tipo} style={{ fontSize: 12, padding: '4px 10px', borderRadius: 8, background: C.card2, border: `1px solid ${C.border}` }}>
                  <span style={{ color: C.muted }}>{ROT_AUX[tipo]} </span>
                  <b style={{ color: k === 'ok' ? C.text : C[k] }}>{O.fmtAux(tipo, a.value)}</b>
                </span>
              );
            })}
          </div>
        </>
      )}
    </section>
  );
}

// ═══════════════════════════════════════════════════════════════ janelas do gráfico

type Janela = 'painel' | '24h' | '2d' | '7d' | '30d' | 'livre';
const HORAS: Record<'24h' | '2d' | '7d' | '30d', number> = { '24h': 24, '2d': 48, '7d': 168, '30d': 720 };
type Vista = 'trafego' | 'erros' | 'potencia';

/** "2026-12-13T09:30" para o <input type="datetime-local"> (hora local do navegador). */
const paraInput = (t: number) => {
  const d = new Date(t - new Date(t).getTimezoneOffset() * 60000);
  return d.toISOString().slice(0, 16);
};

/** Busca uma janela longa quando o período muda (null = a janela do painel, que já veio com o dashboard). */
function useJanelaLonga<T>(
  periodo: PeriodoHistorico | null, busca: ((l: LinkCartao, p: PeriodoHistorico) => Promise<T>) | undefined, link: LinkCartao | undefined
): { dado: T | null; buscando: boolean; erro: string | null } {
  const [dado, setDado] = React.useState<T | null>(null);
  const [buscando, setBuscando] = React.useState(false);
  const [erro, setErro] = React.useState<string | null>(null);
  React.useEffect(() => {
    setDado(null); setErro(null);
    if (!periodo || !busca || !link) { setBuscando(false); return; }
    let vivo = true; // fechou o modal ou trocou de janela no meio: descarta
    setBuscando(true);
    busca(link, periodo)
      .then((d) => { if (vivo) setDado(d); })
      .catch((e) => { if (vivo) setErro(String(e?.message ?? e)); })
      .finally(() => { if (vivo) setBuscando(false); });
    return () => { vivo = false; };
    // Só a identidade do link: o objeto muda a cada refresh e refazer 7 dias a cada 30 s é o que isto evita.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [periodo, link?.host, link?.iface, busca]);
  return { dado, buscando, erro };
}

function useLarguraJanela(): number {
  const [w, setW] = React.useState(() => window.innerWidth);
  React.useEffect(() => {
    const f = () => setW(window.innerWidth);
    window.addEventListener('resize', f);
    return () => window.removeEventListener('resize', f);
  }, []);
  return w;
}

/** O quadro "Erros / descartes": o valor de agora, e só chama de limpa a interface que teve os quatro itens lidos. */
function quadroErros(s: SeriesErros): { valor: string; k: K; sub: string; title?: string } {
  const v = (c: keyof SeriesErros) => ultimoValor(s[c]);
  const soma = (a?: number, b?: number) => (a === undefined && b === undefined ? undefined : (a ?? 0) + (b ?? 0));
  const e = soma(v('errosIn'), v('errosOut')), d = soma(v('descartesIn'), v('descartesOut'));
  const par = (a?: number, b?: number) => `${fmtPacotes(a)} / ${fmtPacotes(b)}`;
  const title = `erros ${par(v('errosIn'), v('errosOut'))} · descartes ${par(v('descartesIn'), v('descartesOut'))} por segundo (entrada / saída)`;
  if ((e ?? 0) + (d ?? 0) > 0) return { valor: par(e, d), k: (e ?? 0) > 0 ? 'crit' : 'warn', sub: title, title };
  const falta = faltando(s);
  const vezes = ITENS_ERRO.map((x) => ultimaOcorrencia(s[x.chave])).filter((t): t is number => t !== undefined);
  const sub = vezes.length ? `agora; o último foi às ${new Date(Math.max(...vezes)).toLocaleTimeString('pt-BR', { hour: '2-digit', minute: '2-digit' })}`
    : falta.length ? `sem dados de ${falta.join(', ')}` : 'interface limpa';
  return { valor: 'nenhum', k: 'ok', sub, title };
}

// ═══════════════════════════════════════════════════════════════ modal

export const LinkDetailsModal: React.FC<Props> = ({
  data, sourceLabel, targetLabel, series = [], request, fimDaJanela, focusSide, publico = false, onClose,
}) => {
  const theme = useTheme2();
  const escuro = theme.isDark;
  const C = coresCbpf(escuro);
  const P = paletteFor(escuro ? 'dark' : 'light');
  const largura = useLarguraJanela();
  const estreito = largura < 640;
  const status: LinkStatus = data?.status ?? 'unknown';
  const est = ESTADO[status] ?? ESTADO.unknown;
  // Público: só tráfego, histórico e a velocidade do link — sem estado, motivo nem DCO.
  const corEstado = publico ? C.acc : C[est.k];

  const src = getSide(data, 'source', sourceLabel);
  const tgt = getSide(data, 'target', targetLabel);
  // O modal SEMPRE mostra uma única interface. Sem lado definido (clique na linha) → origem.
  const lado = focusSide === 'target' ? tgt : src;
  const focus = publico ? semDadosPrivados(lado) : lado;

  // Histórico da janela do painel pelos bindings (quando o cartão não acha a interface).
  const inHist = React.useMemo(() => resolveBindingSeries(series, focus.inboundBinding), [series, focus.inboundBinding]);
  const outHist = React.useMemo(() => resolveBindingSeries(series, focus.outboundBinding), [series, focus.outboundBinding]);

  // A interface no modelo do cartão. extrairLinks lê o painel inteiro (~30 ms com 4 mil séries):
  // uma vez por refresh, e só com o modal aberto.
  const links = React.useMemo(() => extrairLinks(series), [series]);
  const achado = cartaoDoLado(series, links, focus);
  const cartao = achado.link ? paraCartao(achado.link, status, series, focus, publico) : undefined;
  const agora = fimDaJanela ?? Date.now();

  // Busca das janelas longas com identidade FIXA: recriada a cada refresh, uma janela de 7d aberta voltaria
  // ao Zabbix a cada 30 s — justamente o peso que ela existe pra evitar.
  const requestRef = React.useRef(request);
  requestRef.current = request;
  const fimRef = React.useRef(agora);
  fimRef.current = agora;
  const refIdRef = React.useRef(achado.refId);
  refIdRef.current = achado.refId;
  // No público o link que o cartão devolve vem sem interface e roteador: as buscas usam o original.
  const linkRef = React.useRef(achado.link);
  linkRef.current = achado.link;
  const buscar = React.useCallback<BuscaHistorico>(
    (l, p) => buscarHistoricoInterno(requestRef.current, linkRef.current ?? l, p, fimRef.current, refIdRef.current), []);
  // No público a busca só da interface não passa (o anônimo só roda as queries salvas): ver historicoPublico.
  const buscarPublico = React.useCallback<BuscaHistorico>(
    (l, p) => buscarHistoricoPublico(requestRef.current, linkRef.current ?? l, p, fimRef.current), []);
  const busca = !request || !cartao ? undefined : noDashboardPublico() ? buscarPublico : buscar;
  const buscarErros = React.useCallback(
    (l: LinkCartao, p: PeriodoHistorico) => buscarErrosInterno(requestRef.current, linkRef.current ?? l, p, fimRef.current, refIdRef.current), []);

  // ── o que mostrar ─────────────────────────────────────────────────────
  const iface = cartao ? cartao.iface : focus.iface;
  // A velocidade do link aparece também no público (é a mesma dos cards do mapa).
  const speed = cartao?.speed ?? data?.linkSpeed;
  const rxAgora = cartao ? cartao.rx : focus.inbound;
  const txAgora = cartao ? cartao.tx : focus.outbound;
  // Só o que parece endereço: o item de IP às vezes traz texto ("Sem IP").
  const ips = publico ? [] : (cartao?.ip ?? splitIps(focus.ip).map(canonicalizeIpv6)).filter((ip) => /^[0-9a-f:.]+(\/\d+)?$/i.test(ip) && /[.:]/.test(ip));
  const via = cartao && !publico ? descricaoLink(cartao) : '';
  const remota = cartao && !publico ? pontaRemota(cartao) : '';
  const optica = publico ? undefined : cartao ? cartao.optica : opticaDosBindings(focus, series);
  const uso = speed && (rxAgora !== undefined || txAgora !== undefined) ? (Math.max(rxAgora ?? 0, txAgora ?? 0) / speed) * 100 : undefined;
  const kUso: K = uso === undefined ? 'na' : uso >= 80 ? 'crit' : uso >= 50 ? 'warn' : 'ok';
  const desde = !publico && cartao?.estadoDesde && (status === 'down' || status === 'warning') ? fmtDesde(cartao.estadoDesde, agora) : '';
  // Erros e descartes na janela do painel, lidos direto das consultas: o que não veio não vira zero.
  const hostOrig = achado.link?.host ?? '', ifaceOrig = achado.link?.iface;
  const errosPainel = React.useMemo<SeriesErros>(
    () => (publico || !ifaceOrig ? {} : extrairErros(series, hostOrig, ifaceOrig)), [publico, series, hostOrig, ifaceOrig]);
  const temErros = ITENS_ERRO.some((x) => errosPainel[x.chave]);
  const kpiErros: ReturnType<typeof quadroErros> | undefined = publico ? undefined : temErros ? quadroErros(errosPainel)
    : focus.errors !== undefined ? { valor: focus.errors > 0 ? fmtPacotes(focus.errors) : 'nenhum', k: focus.errors > 0 ? 'crit' : 'ok', sub: 'erros da interface' }
    : cartao ? { valor: '—', k: 'na', sub: 'a consulta do painel não traz estes itens' } : undefined;
  const histPainel = cartao?.historico && (cartao.historico.rx || cartao.historico.tx) ? cartao.historico : {
    rx: inHist ? { t: inHist.times, v: inHist.values } : undefined,
    tx: outHist ? { t: outHist.times, v: outHist.values } : undefined,
  };
  // Série só com valores-sentinela (−40/−99/−60) não é medida: o gráfico sairia vazio.
  const temValor = (d?: Direcao) => !!d?.serie && d.serie.v.some((v) => v !== -40 && v !== -99 && v !== -60);
  const temPotencia = !!optica && !optica.semDom && (temValor(optica.rx) || temValor(optica.tx));

  // ── janela do gráfico (sob demanda, só desta interface) ───────────────
  const [vistaEscolhida, setVista] = React.useState<Vista>('trafego');
  const vista: Vista = (vistaEscolhida === 'potencia' && temPotencia) || (vistaEscolhida === 'erros' && temErros) ? vistaEscolhida : 'trafego';
  // Os erros das janelas longas só são pedidos depois que a aba foi aberta uma vez.
  const [abriuErros, setAbriuErros] = React.useState(false);
  const [janela, setJanela] = React.useState<Janela>('painel');
  const [livre, setLivre] = React.useState<{ de: number; ate: number } | null>(null);
  const [editandoLivre, setEditandoLivre] = React.useState(false);
  const [deTxt, setDeTxt] = React.useState(() => paraInput(agora - 24 * 3600e3));
  const [ateTxt, setAteTxt] = React.useState(() => paraInput(agora));
  // Trecho aproximado no gráfico (arraste): os números embaixo são calculados só nele.
  const [faixa, setFaixa] = React.useState<Faixa>(null);

  const periodo = React.useMemo<PeriodoHistorico | null>(() => (janela === 'painel' ? null
    : janela === 'livre' ? (livre ? { de: livre.de, ate: livre.ate } : null) : { horas: HORAS[janela] }), [janela, livre]);
  React.useEffect(() => setFaixa(null), [periodo]);
  const trafegoLongo = useJanelaLonga(periodo, busca, cartao);
  const errosLongo = useJanelaLonga(abriuErros ? periodo : null, busca && !publico && !noDashboardPublico() ? buscarErros : undefined, cartao);
  const longo = trafegoLongo.dado;
  const { buscando, erro } = vista === 'erros' ? errosLongo : trafegoLongo;
  const errosVista = janela === 'painel' ? errosPainel : errosLongo.dado ?? undefined;
  const houveErro = !!errosVista && ITENS_ERRO.some((x) => ultimaOcorrencia(errosVista[x.chave]) !== undefined);

  const serie = janela === 'painel' ? histPainel : longo ?? undefined;
  const picoBuscado = janela === 'painel' ? undefined : longo?.pico;
  const pico = picoBuscado && (picoAcrescenta(serie?.rx, picoBuscado.rx) || picoAcrescenta(serie?.tx, picoBuscado.tx)) ? picoBuscado : undefined;
  const amostragem = amostragemDe(vista === 'erros' ? ITENS_ERRO.map((x) => errosVista?.[x.chave]).find(Boolean) : serie?.rx ?? serie?.tx);
  // Com um trecho aproximado, Atual/Média/Máx são só desse trecho (e o "Atual" vira o último ponto dele).
  const corta = (a?: Amostras): Amostras | undefined => {
    if (!a || !faixa) return a;
    const t: number[] = [], v: number[] = [];
    a.t.forEach((x, i) => { if (x >= faixa[0] && x <= faixa[1]) { t.push(x); v.push(a.v[i]); } });
    return t.length ? { t, v } : undefined;
  };
  const fmtMomento = (t: number) => new Date(t).toLocaleString('pt-BR', { day: '2-digit', month: '2-digit', hour: '2-digit', minute: '2-digit' });
  const rotuloUltimo = faixa || (janela === 'livre' && livre && livre.ate < agora - 5 * 60e3) ? 'Último' : 'Atual';
  const qual = janela === 'livre' ? 'o período' : publico && janela === '24h' ? '1d' : janela;

  // Esc fecha
  React.useEffect(() => {
    const f = (e: KeyboardEvent) => { if (e.key === 'Escape') onClose(); };
    window.addEventListener('keydown', f);
    return () => window.removeEventListener('keydown', f);
  }, [onClose]);

  const coresGraf = React.useMemo<CoresGrafico>(() => ({
    texto: C.text, suave: C.muted, grade: escuro ? 'rgba(255,255,255,.08)' : 'rgba(31,35,40,.10)',
    fundoDica: escuro ? '#1c2128' : '#ffffff', bordaDica: C.border, entrada: P.setaIn, saida: P.setaOut, aviso: C.warn, critico: C.crit,
  }), [escuro]); // eslint-disable-line react-hooks/exhaustive-deps
  const altura = estreito ? 200 : 250;

  // Público: só períodos prefixados, para o visitante não pedir consultas grandes ao banco.
  const JANELAS: Array<{ label: string; value: Janela; title?: string }> = publico ? [
    { label: 'Agora', value: 'painel', title: 'A última hora' },
    { label: '1d', value: '24h', title: 'Último dia' }, { label: '7d', value: '7d', title: 'Últimos 7 dias' }, { label: '30d', value: '30d', title: 'Últimos 30 dias' },
  ] : [
    { label: 'Painel', value: 'painel', title: 'O período do dashboard' },
    { label: '24h', value: '24h' }, { label: '2d', value: '2d' }, { label: '7d', value: '7d' }, { label: '30d', value: '30d' },
    { label: livre ? 'Período ✓' : 'Outro período', value: 'livre', title: 'Escolher início e fim' },
  ];
  const escolheJanela = (j: Janela) => {
    if (j === 'livre' && publico) return;
    if (j === 'livre') { setEditandoLivre(true); if (livre) setJanela('livre'); return; }
    setEditandoLivre(false);
    setJanela(j);
  };
  const deMs = new Date(deTxt).getTime(), ateMs = new Date(ateTxt).getTime();
  const livreValido = isFinite(deMs) && isFinite(ateMs) && ateMs > deMs;

  const campo: React.CSSProperties = {
    background: escuro ? '#0d1117' : '#ffffff', color: C.text, border: `1px solid ${C.border}`, borderRadius: 7,
    padding: '4px 8px', fontSize: 12.5, colorScheme: escuro ? 'dark' : 'light', minWidth: 0, maxWidth: '100%',
  };
  const botao = (ativo = true): React.CSSProperties => ({
    padding: '5px 12px', fontSize: 12.5, fontWeight: 700, borderRadius: 7, cursor: ativo ? 'pointer' : 'not-allowed',
    border: `1px solid ${tint(C.acc, 0.55)}`, background: tint(C.acc, ativo ? 0.18 : 0.06), color: ativo ? C.text : C.muted, whiteSpace: 'nowrap',
  });

  const legenda = vista === 'trafego' && (
    <div style={{ marginTop: 10, display: estreito ? 'flex' : 'grid', flexDirection: 'column', gridTemplateColumns: 'max-content repeat(3, minmax(0, max-content))',
      columnGap: 22, rowGap: estreito ? 6 : 4, fontSize: 12.5, fontVariantNumeric: 'tabular-nums' }}>
      {([['rx', '↓ Entrada', P.setaIn, rxAgora], ['tx', '↑ Saída', P.setaOut, txAgora]] as const).map(([d, rot, cor, val]) => {
        const r = resumo(corta(serie?.[d]), corta(pico?.[d]));
        const item = (t: string, v?: number) => {
          // Acima da capacidade = erro de contador gravado no Zabbix, não tráfego de verdade.
          const suspeito = !!speed && v !== undefined && v > speed;
          return (
            <span style={{ whiteSpace: 'nowrap' }} title={suspeito ? 'Acima da capacidade do link: erro de contador gravado no Zabbix, não tráfego real.' : undefined}>
              <span style={{ color: C.muted, marginRight: 6 }}>{t}</span><b style={{ color: suspeito ? C.warn : undefined }}>{formatBitsPerSec(v)}{suspeito ? ' ⚠' : ''}</b>
            </span>
          );
        };
        const cel = [
          <span key="r" style={{ fontWeight: 700, color: cor, whiteSpace: 'nowrap' }}>{rot}</span>,
          <React.Fragment key="a">{item(rotuloUltimo, faixa ? r.ultimo : r.ultimo ?? val)}</React.Fragment>,
          <React.Fragment key="m">{item('Média', r.media)}</React.Fragment>,
          <React.Fragment key="x">{item(pico ? 'Pico' : 'Máx', r.maximo)}</React.Fragment>,
        ];
        return estreito
          ? <div key={d} style={{ display: 'flex', flexWrap: 'wrap', gap: '2px 14px' }}>{cel}</div>
          : <React.Fragment key={d}>{cel}</React.Fragment>;
      })}
    </div>
  );

  // Nas janelas longas o último ponto é o maior valor do bloco (às vezes de uma hora), não o de agora.
  const rotulo = janela === 'painel' || faixa ? rotuloUltimo : 'Último bloco';
  const legendaErros = vista === 'erros' && errosVista && houveErro && (
    <div style={{ marginTop: 10, display: 'grid', gridTemplateColumns: estreito ? 'minmax(0, 1fr)' : 'max-content repeat(3, minmax(0, max-content))',
      columnGap: 22, rowGap: estreito ? 6 : 4, fontSize: 12.5, fontVariantNumeric: 'tabular-nums' }}>
      {LINHAS_ERRO.filter((l) => errosVista[l.chave]).map((l) => {
        const a = corta(errosVista[l.chave]);
        const quando = ultimaOcorrencia(a);
        const item = (t: string, v: string) => <span style={{ whiteSpace: 'nowrap' }}><span style={{ color: C.muted, marginRight: 6 }}>{t}</span><b>{v}</b></span>;
        const nome = <span style={{ fontWeight: 700, color: quando === undefined ? C.muted : coresGraf[l.cor], whiteSpace: 'nowrap' }}>{l.nome}</span>;
        const cel = quando === undefined ? <>{nome}<span style={{ color: C.muted, gridColumn: estreito ? undefined : 'span 3' }}>nenhum</span></> : (
          <>{nome}{item(rotulo, `${fmtPacotes(ultimoValor(a))}/s`)}{item('Máx', `${fmtPacotes(Math.max(...a!.v))}/s`)}{item('Última vez', fmtMomento(quando))}</>
        );
        return estreito ? <div key={l.chave} style={{ display: 'flex', flexWrap: 'wrap', gap: '2px 14px' }}>{cel}</div> : <React.Fragment key={l.chave}>{cel}</React.Fragment>;
      })}
    </div>
  );

  const corpoGrafico = vista === 'potencia' && optica ? (
    <GraficoPotencia rx={optica.rx} tx={optica.tx} cores={coresGraf} altura={altura} faixa={faixa} onFaixa={setFaixa} />
  ) : janela !== 'painel' && buscando ? (
    <Vazio C={C} altura={altura}>buscando {qual} desta interface…</Vazio>
  ) : janela !== 'painel' && erro ? (
    <Vazio C={C} altura={altura} k="warn" title={erro}>não deu pra buscar {qual}: {erro}</Vazio>
  ) : vista === 'erros' ? (
    errosVista && houveErro ? <GraficoErros series={errosVista} cores={coresGraf} altura={altura} faixa={faixa} onFaixa={setFaixa} />
      : errosVista && faltando(errosVista).length < ITENS_ERRO.length
        ? <Vazio C={C} altura={altura} k="ok">Nenhum erro ou descarte no período.{faltando(errosVista).length > 0 && ` Sem dados de: ${faltando(errosVista).join(', ')}.`}</Vazio>
        : <Vazio C={C} altura={altura}>Sem dados de erros e descartes desta interface no período.</Vazio>
  ) : serie?.rx || serie?.tx ? (
    <GraficoTrafego rx={serie?.rx} tx={serie?.tx} rxPico={pico?.rx} txPico={pico?.tx} speed={speed} cores={coresGraf} altura={altura} faixa={faixa} onFaixa={setFaixa} />
  ) : (
    <Vazio C={C} altura={altura}>
      {janela === 'painel' ? 'Sem histórico na janela do painel (a consulta devolveu menos de dois pontos).'
        : janela === 'livre' ? 'Sem dados desta interface no período.' : `Sem dados de ${qual} desta interface.`}
    </Vazio>
  );

  return createPortal(
    <div
      onClick={onClose}
      style={{ position: 'fixed', inset: 0, background: 'rgba(1,4,9,.62)', zIndex: 9999, display: 'flex', overflowY: 'auto', padding: estreito ? '10px 8px' : '4vh 16px' }}
    >
      <div
        role="dialog" aria-modal="true" aria-label={`Detalhes da interface de ${focus.label}`}
        onClick={(e) => e.stopPropagation()}
        style={{
          margin: 'auto', width: 'min(980px, 100%)', boxSizing: 'border-box', overflow: 'hidden', borderRadius: 16,
          background: theme.colors.background.primary, color: C.text, border: `1px solid ${C.border}`, borderTop: `3px solid ${corEstado}`,
          boxShadow: escuro ? '0 24px 70px rgba(0,0,0,.7)' : '0 24px 70px rgba(15,23,42,.25)', fontVariantNumeric: 'tabular-nums',
        }}
      >
        {/* ── cabeçalho ── */}
        <header style={{ padding: estreito ? '14px 14px 12px' : '16px 20px 14px', background: `radial-gradient(900px 220px at 0% 0%, ${tint(corEstado, escuro ? 0.14 : 0.07)}, transparent 70%)` }}>
          <div style={{ display: 'flex', alignItems: 'flex-start', gap: 12 }}>
            <span style={{ flex: 'none', width: 34, height: 34, borderRadius: '50%', marginTop: 2, display: 'inline-flex', alignItems: 'center', justifyContent: 'center', background: corEstado, color: escuro ? '#0d1117' : '#ffffff' }}>
              {publico ? <span style={{ fontSize: 17, fontWeight: 800 }}>⇅</span> : <Icone k={est.k} s={18} />}
            </span>
            <div style={{ flex: 1, minWidth: 0 }}>
              <Rotulo C={C}>{publico ? 'Tráfego do link' : 'Detalhes da interface'}</Rotulo>
              <div style={{ display: 'flex', flexWrap: 'wrap', alignItems: 'baseline', gap: '2px 10px', marginTop: 2 }}>
                <span style={{ fontSize: estreito ? 18 : 21, fontWeight: 800, overflowWrap: 'anywhere' }}>{focus.label}</span>
                {iface && <span style={{ fontFamily: 'monospace', fontSize: 14, fontWeight: 700, color: P.ip, overflowWrap: 'anywhere' }}>{iface}</span>}
              </div>
              <div style={{ marginTop: 2, fontSize: 12.5, color: C.muted, overflowWrap: 'anywhere' }}>
                ↔ link com <b style={{ color: C.text, fontWeight: 600 }}>{lado === src ? targetLabel : sourceLabel}</b>
                {remota && <> · ponta remota {remota}</>}
              </div>
            </div>
            <button type="button" onClick={onClose} aria-label="Fechar" title="Fechar (Esc)" style={{
              flex: 'none', width: 34, height: 34, borderRadius: 9, border: `1px solid ${C.border}`, background: C.card, color: C.muted, cursor: 'pointer', fontSize: 15,
            }}>✕</button>
          </div>

          <div style={{ display: 'flex', flexWrap: 'wrap', gap: 6, marginTop: 10 }}>
            {!publico && <Pilula cor={corEstado} k={est.k}>{est.txt}{desde && ` · ${desde}`}</Pilula>}
            {!publico && data?.dco && <Pilula cor={P.dco} title="Enlace de fibra coerente (DCO, ZR/ZR+)">DCO · fibra coerente</Pilula>}
            {speed ? <Pilula cor={C.muted}>{formatCapacidade(speed).replace('/s', '')}</Pilula> : null}
            {ips.map((ip) => (
              <span key={ip} title="IP da interface. Clique para selecionar." style={{
                fontFamily: 'monospace', fontSize: 12, padding: '3px 9px', borderRadius: 999, border: `1px solid ${C.border}`, background: C.card,
                userSelect: 'all', cursor: 'text', overflowWrap: 'anywhere', maxWidth: '100%',
              }}>{ip}</span>
            ))}
          </div>
          {!publico && data?.statusDetail && (
            <div style={{ marginTop: 10, fontSize: 12.5, color: C.text, padding: '7px 10px', borderRadius: 8, background: tint(corEstado, 0.1), borderLeft: `3px solid ${corEstado}`, overflowWrap: 'anywhere' }}>
              {data.statusDetail}
            </div>
          )}
          {via && <div style={{ marginTop: 8, fontSize: 12, color: C.muted, overflowWrap: 'anywhere' }} title={cartao?.descricao}>{via}</div>}
        </header>

        <div style={{ padding: estreito ? '0 14px 14px' : '0 20px 20px', display: 'flex', flexDirection: 'column', gap: 12 }}>
          {/* ── agora ── */}
          <div style={{ display: 'grid', gridTemplateColumns: `repeat(auto-fit, minmax(${estreito ? 140 : 170}px, 1fr))`, gap: 10 }}>
            <Kpi C={C} rotulo="↓ Entrada" valor={formatBitsPerSec(rxAgora)} cor={P.inbound} sub="agora" />
            <Kpi C={C} rotulo="↑ Saída" valor={formatBitsPerSec(txAgora)} cor={P.outbound} sub="agora" />
            <Kpi C={C} rotulo="Uso da capacidade" valor={uso === undefined ? '—' : `${uso.toFixed(1).replace('.', ',')}%`} cor={uso === undefined ? C.muted : C[kUso]}
              barra={uso} sub={speed ? `de ${formatCapacidade(speed).replace('/s', '')}, sentido mais carregado` : 'capacidade desconhecida'} title={tituloCapac(speed)} />
            {kpiErros && <Kpi C={C} rotulo="Erros / descartes" valor={kpiErros.valor} cor={kpiErros.k === 'na' ? C.muted : C[kpiErros.k]} sub={kpiErros.sub} title={kpiErros.title} />}
          </div>

          {/* ── gráfico ── */}
          <section style={{ background: C.card, border: `1px solid ${C.border}`, borderRadius: 12, padding: estreito ? '10px 10px 12px' : '12px 14px 14px', minWidth: 0 }}>
            <div style={{ display: 'flex', flexWrap: 'wrap', alignItems: 'center', justifyContent: 'space-between', gap: 8 }}>
              {temPotencia || temErros
                ? <Segmentos<Vista> C={C} rotulo="O que mostrar" valor={vista} onChange={(v) => { setVista(v); setFaixa(null); if (v === 'erros') setAbriuErros(true); }}
                  opcoes={[{ label: 'Tráfego', value: 'trafego' }, ...(temErros ? [{ label: 'Erros e descartes', value: 'erros' as const }] : []),
                    ...(temPotencia ? [{ label: 'Potência óptica', value: 'potencia' as const }] : [])]} />
                : <Rotulo C={C}>Tráfego</Rotulo>}
              {vista !== 'potencia' && busca && (
                <Segmentos C={C} rotulo="Período do gráfico" valor={editandoLivre ? 'livre' : janela} onChange={escolheJanela} opcoes={JANELAS} />
              )}
            </div>
            {vista !== 'potencia' && editandoLivre && busca && (
              <div style={{ marginTop: 8, display: 'flex', flexWrap: 'wrap', alignItems: 'center', gap: 8, fontSize: 12.5, color: C.muted }}>
                <label style={{ display: 'inline-flex', alignItems: 'center', gap: 6, minWidth: 0 }}>De <input type="datetime-local" value={deTxt} onChange={(e) => setDeTxt(e.target.value)} style={campo} /></label>
                <label style={{ display: 'inline-flex', alignItems: 'center', gap: 6, minWidth: 0 }}>até <input type="datetime-local" value={ateTxt} onChange={(e) => setAteTxt(e.target.value)} style={campo} /></label>
                <button type="button" disabled={!livreValido} style={botao(livreValido)} onClick={() => { setLivre({ de: deMs, ate: ateMs }); setJanela('livre'); }}>Mostrar</button>
                {!livreValido && <span style={{ color: C.warn }}>o fim precisa ser depois do início</span>}
              </div>
            )}
            <div style={{ marginTop: 8, display: 'flex', flexWrap: 'wrap', justifyContent: 'space-between', alignItems: 'center', gap: 6, minHeight: 22, fontSize: 11.5, color: C.muted }}>
              <span>
                {vista === 'potencia' ? 'Rx e Tx em dBm, com os limiares do transceiver'
                  : faixa ? <>números do trecho <b style={{ color: C.text }}>{fmtMomento(faixa[0])} – {fmtMomento(faixa[1])}</b></>
                  : vista === 'erros' ? `pacotes por segundo${janela !== 'painel' && amostragem !== undefined ? ` · o maior valor a cada ${fmtAmostragem(amostragem).replace(/^1 /, '')}` : ''}`
                  : amostragem !== undefined ? `amostragem de ${fmtAmostragem(amostragem)}${pico ? ' · linha tracejada = pico de cada bloco' : ''}` : ''}
              </span>
              {faixa
                ? <button type="button" onClick={() => setFaixa(null)} style={botao()}>↺ voltar ao período inteiro</button>
                : !TOQUE && (vista !== 'erros' || houveErro) && <span>arraste no gráfico para aproximar · duplo clique volta</span>}
            </div>
            <div style={{ marginTop: 4, minWidth: 0 }}>{corpoGrafico}</div>
            {legenda}
            {legendaErros}
          </section>

          {/* ── óptica ── */}
          {optica && <BlocoOptica o={optica} nota={cartao ? notaHerdada(cartao) : undefined} C={C} estreito={estreito} recebendo={(rxAgora ?? 0) > 1000} />}
        </div>
      </div>
    </div>,
    document.body
  );
};

const TOQUE = typeof window !== 'undefined' && !!window.matchMedia?.('(pointer: coarse)').matches;

const Vazio: React.FC<{ C: Cores; altura: number; k?: K; title?: string; children: React.ReactNode }> = ({ C, altura, k, title, children }) => (
  <div title={title} style={{ height: altura, display: 'flex', alignItems: 'center', justifyContent: 'center', textAlign: 'center', padding: 12, boxSizing: 'border-box',
    fontSize: 12.5, color: k ? C[k] : C.muted, border: `1px dashed ${C.border}`, borderRadius: 10, overflowWrap: 'anywhere', overflow: 'hidden' }}>
    {children}
  </div>
);
