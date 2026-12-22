// utils/filtroExato.ts — o filtro de host e de item que traz só as séries que
// o mapa usa.
//
// As consultas costumam ser largas (uma regex que pega todas as interfaces
// dos roteadores), porque é assim que se monta o mapa: tudo aparece na lista
// para escolher. Com o mapa pronto, a maior parte do que chega não é usada
// por nenhum binding — e é buscada no Zabbix, trafegada e indexada a cada
// atualização. Isto olha os bindings do mapa, acha a série que cada um usa e
// monta, por consulta, as duas regex para colar nos campos Host e Item.
//
// O filtro não pode derrubar o mapa depois: da descrição da interface ele só
// guarda a primeira palavra (o resto muda quando alguém edita no roteador), e
// link fora do ar continua no filtro mesmo sem série agora — senão não voltaria
// ao mapa quando a porta subisse.

import { DataFrame } from '@grafana/data';
import { NetworkTopology } from '../types';
import { medidasAmbiguas, MetricBinding, seriesDoBinding, stableMatch } from './dataBinding';
import { ITENS_ERRO } from './errosInterface';
import { lerItemDePorta } from './itemDePorta';

export interface FiltroDaConsulta {
  refId: string;
  /** Séries que a consulta traz hoje */
  total: number;
  /** Séries que algum binding usa */
  usadas: number;
  /** Séries que chegariam com o filtro colado — conferido aplicando as duas
   *  regex nas séries de agora. Pode passar um pouco de `usadas`: host e item
   *  são campos separados, então um item usado num host vem também de outro
   *  host da lista que tenha item com o mesmo nome. */
  chegam: number;
  /** Regex para o campo Host — vazio quando as séries não têm os rótulos
   *  host/item (consulta de outro datasource, não do Zabbix). */
  host: string;
  /** Regex para o campo Item */
  item: string;
}

export interface FiltroExato {
  consultas: FiltroDaConsulta[];
  /** Links e equipamentos sem série agora que ficaram no filtro mesmo assim */
  mantidos: string[];
  /** "Onde: texto do binding" sem série agora e sem jeito de pôr no filtro */
  semSerie: string[];
  /** Bindings de texto genérico ("ping"), que casam com medidas de mais de um item */
  genericos: string[];
}

interface BindingNoMapa {
  binding: MetricBinding;
  /** O nome do equipamento, ou "origem ↔ destino" do link */
  lugar: string;
}

/** Todo objeto com `match` de texto preenchido é um binding — pega os dos nós,
 *  dos links, dos limiares de óptica e das infos de módulo sem listar campo
 *  por campo (um binding novo entra sozinho). */
export function bindingsComLugar(topo: NetworkTopology | undefined): BindingNoMapa[] {
  const achados: BindingNoMapa[] = [];
  let lugar = '';
  const visita = (o: unknown) => {
    if (!o || typeof o !== 'object') return;
    if (Array.isArray(o)) {
      o.forEach(visita);
      return;
    }
    const obj = o as Record<string, unknown>;
    if (typeof obj.match === 'string' && obj.match) achados.push({ binding: obj as unknown as MetricBinding, lugar });
    for (const k of Object.keys(obj)) visita(obj[k]);
  };
  const nomes = new Map((topo?.nodes ?? []).map((n) => [n.id, n.data?.label || n.id]));
  for (const n of topo?.nodes ?? []) {
    lugar = nomes.get(n.id)!;
    visita(n.data);
  }
  for (const e of topo?.edges ?? []) {
    lugar = `${nomes.get(e.source) ?? e.source} ↔ ${nomes.get(e.target) ?? e.target}`;
    visita(e.data);
  }
  return achados;
}

export const bindingsDoMapa = (topo: NetworkTopology | undefined): MetricBinding[] => bindingsComLugar(topo).map((x) => x.binding);

/** Escapa um texto para valer literalmente dentro de /.../ — a barra também,
 *  porque é ela que delimita a regex no campo do Zabbix. */
function literal(texto: string): string {
  return texto.replace(/[\\^$.*+?()[\]{}|\/]/g, '\\$&');
}

const ou = (valores: Iterable<string>) => Array.from(new Set(valores)).sort().map(literal).join('|');

function regexDeHosts(hosts: Set<string>): string {
  return `/^(${ou(hosts)})$/`;
}

/** Um item desmontado. `inteiro` = não é item de porta (ping, sensor): vale o nome todo. */
interface Item {
  tipo: 'interface' | 'optica' | 'inteiro';
  porta?: string;
  descricao?: string;
  metrica: string;
}

const lerItem = (item: string): Item => lerItemDePorta(item) ?? { tipo: 'inteiro', metrica: item };

/** A primeira palavra da descrição: "UPLK_CORE" → "UPLK", "LINK1 …" → "LINK". */
const primeiraPalavra = (descricao: string) => /^(?:\p{L}+|\p{N}+)/u.exec(descricao)?.[0] ?? '';

/** Porta com a descrição reduzida à primeira palavra: `1:31\(UPLK.*\)`.
 *
 *  A palavra é o que separa portas de nome igual: host e item são campos
 *  separados no Zabbix, e nos switches em pilha todos têm uma "1:1". Sem ela o
 *  filtro trazia mais séries que o largo. Ela costuma ser o tipo do link (UPLK,
 *  LACP, PILHA) e sobrevive às edições da descrição. */
function regexDaPorta(i: Item): string {
  const porta = literal(i.porta!);
  if (i.descricao === undefined) return porta;
  const [abre, fecha] = i.tipo === 'interface' ? ['\\(', '\\)'] : [' \\[', '\\]'];
  return `${porta}${abre}${literal(primeiraPalavra(i.descricao))}.*${fecha}`;
}

/** /^(Interface (portas): (métricas)|(portas) - (métricas)|inteiros)$/ — portas e
 *  métricas separadas porque escrever cada nome inteiro passava de 10 mil
 *  caracteres. As portas vão agrupadas pelas métricas que usam: num grupo só, a
 *  métrica de uma porta vinha de todas (e a consulta de óptica trazia mais do
 *  que com o filtro largo). */
function regexDeItens(itens: Item[]): string {
  const partes: string[] = [];
  const junta = (valores: string[]) => Array.from(new Set(valores)).sort().join('|');
  for (const tipo of ['interface', 'optica'] as const) {
    const metricasDaPorta = new Map<string, Set<string>>();
    for (const x of itens) {
      if (x.tipo !== tipo) continue;
      const porta = regexDaPorta(x);
      if (!metricasDaPorta.has(porta)) metricasDaPorta.set(porta, new Set());
      metricasDaPorta.get(porta)!.add(x.metrica);
    }
    const grupos = new Map<string, string[]>();
    for (const [porta, metricas] of metricasDaPorta) {
      const k = ou(metricas);
      grupos.set(k, [...(grupos.get(k) ?? []), porta]);
    }
    for (const [metricas, portas] of grupos) {
      partes.push(tipo === 'interface' ? `Interface (${junta(portas)}): (${metricas})` : `(${junta(portas)}) - (${metricas})`);
    }
  }
  const inteiros = itens.filter((x) => x.tipo === 'inteiro').map((x) => x.metrica);
  if (inteiros.length) partes.push(ou(inteiros));
  return `/^(${partes.join('|')})$/`;
}

/** A regex como o campo do Zabbix a lê: o miolo entre as barras. */
function compila(regex: string): RegExp {
  return new RegExp(regex.slice(1, -1));
}

interface Consulta {
  total: number;
  usadas: Set<string>;
  hosts: Set<string>;
  itens: Item[];
  /** "host|porta" das interfaces usadas */
  portas: Set<string>;
  semRotulo: boolean;
  /** O que a consulta traz hoje, de qualquer porta */
  chegando: Array<{ host: string; item: Item }>;
}

/** O binding sem série, lido do próprio texto. A regex "Interface X\(.*\): Speed"
 *  vira a porta X com qualquer descrição. */
function alvoDoTexto(match: string): { host: string; item: Item } | null {
  const texto = stableMatch(match);
  const p = lerItemDePorta(texto);
  if (p) return p.host ? { host: p.host, item: { ...p, descricao: p.descricao === '.*' ? '' : p.descricao } } : null;
  const corte = texto.indexOf(': ');
  return corte > 0 ? { host: texto.slice(0, corte), item: { tipo: 'inteiro', metrica: texto.slice(corte + 2) } } : null;
}

/** Em quais consultas pôr um binding sem série: a que já traz essa porta; senão
 *  a que traz essa métrica desse equipamento; senão as que trazem essa métrica. */
function consultasPara(porConsulta: Map<string, Consulta>, alvo: { host: string; item: Item }, query?: string): Consulta[] {
  const todas = Array.from(porConsulta).filter(([refId]) => !query || refId === query).map(([, c]) => c);
  const { host, item } = alvo;
  const mesmaMetrica = (x: Item) => x.tipo === item.tipo && x.metrica === item.metrica;
  const naPorta = item.porta && todas.find((c) => c.chegando.some((x) => x.host === host && x.item.tipo === item.tipo && x.item.porta === item.porta));
  if (naPorta) return [naPorta];
  const noHost = todas.find((c) => c.chegando.some((x) => x.host === host && mesmaMetrica(x.item)));
  if (noHost) return [noHost];
  return todas.filter((c) => c.chegando.some((x) => mesmaMetrica(x.item)));
}

/** `publico`: o mapa não mostra erros nem descartes, então eles não entram. */
export function filtroExato(series: DataFrame[], topo: NetworkTopology | undefined, publico = false): FiltroExato {
  const porConsulta = new Map<string, Consulta>();
  const consulta = (refId: string) => {
    let c = porConsulta.get(refId);
    if (!c) {
      c = { total: 0, usadas: new Set(), hosts: new Set(), itens: [], portas: new Set(), semRotulo: false, chegando: [] };
      porConsulta.set(refId, c);
    }
    return c;
  };
  const camposDeDado = (frame: DataFrame) => frame.fields.filter((f) => f.type === 'number' || f.type === 'string');
  for (const frame of series) {
    const c = consulta(frame.refId ?? '');
    for (const f of camposDeDado(frame)) {
      c.total++;
      if (f.labels?.host && f.labels?.item) c.chegando.push({ host: f.labels.host, item: lerItem(f.labels.item) });
    }
  }

  const mantidos = new Set<string>();
  const semSerie = new Set<string>();
  const genericos = new Set<string>();
  const orfaos: Array<{ alvo: { host: string; item: Item }; query?: string; lugar: string; texto: string }> = [];
  const vistos = new Set<string>();
  for (const { binding: b, lugar } of bindingsComLugar(topo)) {
    const texto = `${lugar}: ${stableMatch(b.match)}`;
    if (medidasAmbiguas(series, b)) genericos.add(texto);
    const usadas = seriesDoBinding(series, b);
    if (usadas.length === 0) {
      const alvo = alvoDoTexto(b.match);
      if (alvo) orfaos.push({ alvo, query: b.query, lugar, texto });
      else semSerie.add(texto);
      continue;
    }
    const chave = `${b.query ?? ''}|${b.match}`;
    if (vistos.has(chave)) continue;
    vistos.add(chave);
    for (const s of usadas) {
      const c = consulta(s.refId);
      c.usadas.add(s.id);
      if (s.host && s.item) {
        c.hosts.add(s.host);
        const item = lerItem(s.item);
        c.itens.push(item);
        if (item.tipo === 'interface') c.portas.add(`${s.host}|${item.porta}`);
      } else {
        c.semRotulo = true;
      }
    }
  }

  for (const { alvo, query, lugar, texto } of orfaos) {
    const destinos = consultasPara(porConsulta, alvo, query);
    for (const c of destinos) {
      c.hosts.add(alvo.host);
      c.itens.push(alvo.item);
    }
    if (destinos.length) mantidos.add(lugar);
    else semSerie.add(texto);
  }

  // O modal do link lê erros e descartes direto das séries, sem binding: o que a
  // consulta já traz disso continua vindo
  if (!publico) {
    for (const c of porConsulta.values()) {
      for (const { host, item } of c.chegando) {
        if (item.tipo !== 'interface' || !c.portas.has(`${host}|${item.porta}`)) continue;
        if (ITENS_ERRO.some((x) => x.re.test(item.metrica))) c.itens.push(item);
      }
    }
  }

  const consultas: FiltroDaConsulta[] = [];
  for (const [refId, c] of porConsulta) {
    if (c.usadas.size === 0 && c.itens.length === 0) continue;
    const comRotulo = !c.semRotulo && c.hosts.size > 0;
    const host = comRotulo ? regexDeHosts(c.hosts) : '';
    const item = comRotulo ? regexDeItens(c.itens) : '';
    let chegam = c.usadas.size;
    if (comRotulo) {
      const reHost = compila(host);
      const reItem = compila(item);
      chegam = 0;
      for (const frame of series) {
        if ((frame.refId ?? '') !== refId) continue;
        for (const f of camposDeDado(frame)) {
          if (reHost.test(f.labels?.host ?? '') && reItem.test(f.labels?.item ?? '')) chegam++;
        }
      }
    }
    consultas.push({ refId, total: c.total, usadas: c.usadas.size, chegam, host, item });
  }
  consultas.sort((a, b) => a.refId.localeCompare(b.refId));
  return { consultas, mantidos: Array.from(mantidos), semSerie: Array.from(semSerie), genericos: Array.from(genericos) };
}
