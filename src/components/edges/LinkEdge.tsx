// components/edges/LinkEdge.tsx — Aresta estilo draw.io:
// • âncora LIVRE em qualquer ponto do nó (fração 0..1 do bounding box)
// • roteamento manual por waypoints
// • modo edição: arrasta âncoras (laranja) e waypoints (azul);
//   duplo-clique na linha adiciona waypoint, duplo-clique no waypoint remove.

import React, { useState, useRef, useCallback, useEffect } from 'react';
import { EdgeProps, EdgeLabelRenderer, useInternalNode, useReactFlow, getBezierPath, getSmoothStepPath, Position } from '@xyflow/react';
import { LinkEdgeData, LabelFooter } from '../../types';
import { formatBitsPerSec, formatCapacidade, linkUtilization, splitIps, canonicalizeIpv6, shortenIpv6 } from '../../utils/format';
import { evalOptical, rxThresholds, txThresholds, OpticalLevel } from '../../utils/optics';
import { getEdgeParams } from '../../utils/floatingEdge';
import { ancoraNaBorda, caixaDoNo, imaNoZoom } from '../../utils/ancora';
import { Palette, paletteFor, ensureContrast } from '../../utils/theme';
import { useEditor } from '../EditorContext';
import { useCopiado } from '../useCopiado';

interface Props extends EdgeProps {
  data: LinkEdgeData;
}

type Pt = { x: number; y: number };

function nodeBox(node: any) {
  return {
    x: node.internals.positionAbsolute.x,
    y: node.internals.positionAbsolute.y,
    w: node.measured?.width ?? 0,
    h: node.measured?.height ?? 0,
  };
}

/** Ponto absoluto a partir de uma âncora fracionária 0..1 do nó. */
function anchorToPoint(node: any, a: Pt): Pt {
  const b = nodeBox(node);
  return { x: b.x + a.x * b.w, y: b.y + a.y * b.h };
}

/** Lado do nó mais próximo de uma âncora fracionária (0..1) — define a direção
 *  perpendicular de saída da linha no roteamento ortogonal/curvo. */
function anchorSide(a: Pt): Position {
  const dl = a.x, dr = 1 - a.x, dt = a.y, db = 1 - a.y;
  const m = Math.min(dl, dr, dt, db);
  if (m === dt) return Position.Top;
  if (m === db) return Position.Bottom;
  if (m === dl) return Position.Left;
  return Position.Right;
}

function distToSegment(p: Pt, a: Pt, b: Pt): number {
  const dx = b.x - a.x, dy = b.y - a.y;
  const l2 = dx * dx + dy * dy;
  if (l2 === 0) return Math.hypot(p.x - a.x, p.y - a.y);
  let t = ((p.x - a.x) * dx + (p.y - a.y) * dy) / l2;
  t = Math.max(0, Math.min(1, t));
  return Math.hypot(p.x - (a.x + t * dx), p.y - (a.y + t * dy));
}

/** Interseção de duas retas (infinitas) a-b e c-d. null se paralelas. */
function lineIntersect(a: Pt, b: Pt, c: Pt, d: Pt): Pt | null {
  const r1x = b.x - a.x, r1y = b.y - a.y;
  const r2x = d.x - c.x, r2y = d.y - c.y;
  const denom = r1x * r2y - r1y * r2x;
  if (Math.abs(denom) < 1e-6) return null;
  const t = ((c.x - a.x) * r2y - (c.y - a.y) * r2x) / denom;
  return { x: a.x + t * r1x, y: a.y + t * r1y };
}

/** Polilinha paralela deslocada por `d`: desloca cada segmento perpendicular e
 *  acha os cantos pela interseção dos segmentos vizinhos (sem overshoot/deformação
 *  do método ponto-a-ponto antigo). Usado p/ as duas raias do traçado duplo. */
function offsetPolyline(pts: Pt[], d: number): Pt[] {
  if (pts.length < 2) return pts.slice();
  const segs: Array<{ a: Pt; b: Pt }> = [];
  for (let i = 0; i < pts.length - 1; i++) {
    const dx = pts[i + 1].x - pts[i].x, dy = pts[i + 1].y - pts[i].y;
    const len = Math.hypot(dx, dy) || 1;
    const nx = (-dy / len) * d, ny = (dx / len) * d;
    segs.push({ a: { x: pts[i].x + nx, y: pts[i].y + ny }, b: { x: pts[i + 1].x + nx, y: pts[i + 1].y + ny } });
  }
  const out: Pt[] = [segs[0].a];
  for (let i = 0; i < segs.length - 1; i++) {
    out.push(lineIntersect(segs[i].a, segs[i].b, segs[i + 1].a, segs[i + 1].b) ?? segs[i].b);
  }
  out.push(segs[segs.length - 1].b);
  return out;
}

/** Trecho "quase reto": desvio de até 12 px do mapa e inclinação de até ~3,4°.
 *  Diagonal de propósito (a de AGG → POP, ~35°) passa longe disso. */
const QUASE_RETA_PX = 12;
const QUASE_RETA_INCL = 0.06;

/**
 * Endireita os trechos quase retos da rota. Âncora e waypoint são posicionados
 * à mão e raramente batem no pixel: a linha que devia descer reta saía 3 px
 * torta — invisível no zoom do computador, mas no celular, com o mapa maior,
 * dava pra ver (e no traçado em degrau virava um "dentinho" no fim). Cada
 * trecho quase vertical/horizontal alinha o ponto seguinte ao anterior; a
 * origem fica onde está e o destino desliza um pouco pela borda do nó (sem
 * sair dele). Só na visualização: no modo edição a rota é a salva, pra as
 * alças baterem com a linha.
 */
function endireitar(pts: Pt[], destino: { x: number; y: number; w: number; h: number }): Pt[] {
  const out = pts.map((p) => ({ ...p }));
  for (let i = 0; i < out.length - 1; i++) {
    const a = out[i], b = out[i + 1];
    const dx = Math.abs(b.x - a.x), dy = Math.abs(b.y - a.y);
    if (dx > 0 && dx <= QUASE_RETA_PX && dx <= dy * QUASE_RETA_INCL) b.x = a.x;
    else if (dy > 0 && dy <= QUASE_RETA_PX && dy <= dx * QUASE_RETA_INCL) b.y = a.y;
  }
  const fim = out[out.length - 1];
  fim.x = Math.min(destino.x + destino.w, Math.max(destino.x, fim.x));
  fim.y = Math.min(destino.y + destino.h, Math.max(destino.y, fim.y));
  return out;
}

function ptsToPath(pts: Pt[]): string {
  return pts.map((p, i) => `${i === 0 ? 'M' : 'L'} ${p.x.toFixed(1)} ${p.y.toFixed(1)}`).join(' ');
}


export const LinkEdge: React.FC<Props> = ({ id, source, target, data, selected }) => {
  const sourceNode = useInternalNode(source);
  const targetNode = useInternalNode(target);
  const { editMode, setEdgeWaypoints, setEdgeAnchor, setEdgeData, openLinkDetails, hoverLink, unhoverLink, theme, publicMode } = useEditor();
  const pal = paletteFor(theme);
  // Modo público fora do editor: o card mostra só tráfego e capacidade
  const publico = !!publicMode && !editMode;
  const { screenToFlowPosition, getZoom } = useReactFlow();

  // Quais cards exibir. Esconder é só visual — antes, a única forma de ocultar
  // um card era apagar o nome da interface, o que levava o cadastro junto.
  const cardsSide = data?.cardsSide ?? 'both';
  const showSourceCard = cardsSide === 'both' || cardsSide === 'source';
  const showTargetCard = cardsSide === 'both' || cardsSide === 'target';

  const [localWp, setLocalWp] = useState<Pt[]>(data?.waypoints ?? []);
  const [localSrcA, setLocalSrcA] = useState<Pt | undefined>(data?.sourceAnchor);
  const [localTgtA, setLocalTgtA] = useState<Pt | undefined>(data?.targetAnchor);
  const [localSrcOff, setLocalSrcOff] = useState<Pt | undefined>(data?.sourceLabelOffset);
  const [localTgtOff, setLocalTgtOff] = useState<Pt | undefined>(data?.targetLabelOffset);
  const dragWp = useRef<number | null>(null);
  const dragEnd = useRef<'source' | 'target' | null>(null);
  const dragLabel = useRef<{ which: 'source' | 'target'; startPointer: Pt; startOff: Pt } | null>(null);

  useEffect(() => {
    if (dragWp.current === null) setLocalWp(data?.waypoints ?? []);
  }, [data?.waypoints]);
  useEffect(() => {
    if (dragEnd.current === null) {
      setLocalSrcA(data?.sourceAnchor);
      setLocalTgtA(data?.targetAnchor);
    }
  }, [data?.sourceAnchor, data?.targetAnchor]);
  useEffect(() => {
    if (dragLabel.current === null) {
      setLocalSrcOff(data?.sourceLabelOffset);
      setLocalTgtOff(data?.targetLabelOffset);
    }
  }, [data?.sourceLabelOffset, data?.targetLabelOffset]);

  if (!sourceNode || !targetNode) return null;

  // Ponto de origem/destino: âncora livre OU flutuante (auto)
  const fp = getEdgeParams(sourceNode, targetNode);
  const spSalvo: Pt = localSrcA ? anchorToPoint(sourceNode, localSrcA) : { x: fp.sx, y: fp.sy };
  const tpSalvo: Pt = localTgtA ? anchorToPoint(targetNode, localTgtA) : { x: fp.tx, y: fp.ty };

  // Lado real em que cada ponta toca o nó. Para roteamento ortogonal/curvo a
  // linha PRECISA sair perpendicular a esse lado, senão o getSmoothStepPath
  // recebe uma direção que não bate com o ponto e deforma as pontas.
  // Âncora manual → lado derivado da fração; automático → lado do floatingEdge.
  const sourcePos = localSrcA ? anchorSide(localSrcA) : fp.sourcePos;
  const targetPos = localTgtA ? anchorSide(localTgtA) : fp.targetPos;

  const pathType = data?.pathType ?? 'straight';
  // Curva não tem trecho reto pra endireitar
  const salvos: Pt[] = [spSalvo, ...localWp, tpSalvo];
  const points: Pt[] = editMode || pathType === 'curved' ? salvos : endireitar(salvos, nodeBox(targetNode));
  const sp = points[0];
  const tp = points[points.length - 1];

  let edgePath = '';
  if (pathType === 'curved' && localWp.length === 0) {
    [edgePath] = getBezierPath({
      sourceX: sp.x, sourceY: sp.y, sourcePosition: sourcePos,
      targetX: tp.x, targetY: tp.y, targetPosition: targetPos,
    });
  } else if (pathType === 'step' && localWp.length === 0) {
    [edgePath] = getSmoothStepPath({
      sourceX: sp.x, sourceY: sp.y, sourcePosition: sourcePos,
      targetX: tp.x, targetY: tp.y, targetPosition: targetPos,
      borderRadius: 12,
    });
  } else {
    if (pathType === 'curved') {
      // Aqui sempre há waypoints (o caso sem waypoints é tratado acima via bezier),
      // logo points.length >= 3.
      edgePath = `M ${points[0].x} ${points[0].y}`;
      for (let i = 1; i < points.length - 1; i++) {
        const xc = (points[i].x + points[i + 1].x) / 2;
        const yc = (points[i].y + points[i + 1].y) / 2;
        edgePath += ` Q ${points[i].x} ${points[i].y}, ${xc} ${yc}`;
      }
      edgePath += ` L ${points[points.length - 1].x} ${points[points.length - 1].y}`;
    } else if (pathType === 'step') {
      edgePath = `M ${points[0].x} ${points[0].y}`;
      for (let i = 0; i < points.length - 1; i++) {
        const A = points[i];
        const B = points[i + 1];
        const dx = Math.abs(B.x - A.x);
        const dy = Math.abs(B.y - A.y);
        if (dx > 0 && dy > 0) {
          const goHoriz = dx >= dy;
          const shouldGoHoriz = data?.flipBends ? !goHoriz : goHoriz;
          if (shouldGoHoriz) {
            edgePath += ` L ${B.x} ${A.y}`;
          } else {
            edgePath += ` L ${A.x} ${B.y}`;
          }
        }
        edgePath += ` L ${B.x} ${B.y}`;
      }
    } else {
      edgePath = points.map((p, i) => `${i === 0 ? 'M' : 'L'} ${p.x} ${p.y}`).join(' ');
    }
  }

  // Centro geométrico do conjunto p/ a caixa de tráfego
  const midIdx = (points.length - 1) / 2;
  const lo = Math.floor(midIdx), hi = Math.ceil(midIdx);
  const labelX = (points[lo].x + points[hi].x) / 2;
  const labelY = (points[lo].y + points[hi].y) / 2;

  const status = data?.status ?? 'unknown';
  const util = linkUtilization(Math.max(data?.trafficUp ?? 0, data?.trafficDown ?? 0), data?.linkSpeed);
  const autoStatus: typeof status = status === 'up' && util >= 0.9 ? 'warning' : status;
  // Cor da linha: da paleta do tema, ou a fixada (usuário, regra de cor,
  // aparência do DOWN) com piso de 3:1 sobre o fundo do mapa. O texto do card
  // tem piso de 4,5:1 sobre o card: a mesma cor da linha, num tom legível.
  // O piso mantém o matiz — só escurece/clareia o necessário.
  const color = ensureContrast(data?.color ?? pal.line[autoStatus], pal.canvas, 3);
  const textColor = data?.color
    ? ensureContrast(data.color, pal.surface, 4.5)
    : pal.statusText[autoStatus];
  const strokeWidth = data?.lineWidth ?? (3 + util * 4);

  // Traçado e animação são independentes. Defaults pelo status se não definidos.
  const lineStyle = data?.lineStyle ?? 'solid';
  const animation = data?.animation ??
    ((status === 'up' || status === 'warning') ? 'flow' : status === 'down' ? 'pulse' : 'none');

  // dashArray por traçado
  const styleDash =
    lineStyle === 'dashed' ? '10 7' :
    lineStyle === 'dotted' ? `0.1 ${Math.max(6, strokeWidth * 2)}` :
    '0';
  const round = lineStyle === 'dotted';
  // Animações de movimento precisam de um padrão tracejado pra serem visíveis
  const needsDash = animation === 'flow' || animation === 'reverse';
  const dashArray = styleDash !== '0' ? styleDash : (needsDash ? '12 9' : '0');
  // Linha que só é tracejada por causa da animação ganha um trilho contínuo
  // na mesma cor, mais fraco, por baixo dos traços que andam: sem ele, 43% da
  // linha era vão e, no zoom do mapa inteiro, o link virava uma faixa clara
  // listrada. Tracejado escolhido no estilo (dashed/dotted) fica como está.
  // Sem animação (iPhone, opção desligada) a linha já sai contínua.
  const TRILHO = 0.5;

  const animCss =
    animation === 'flow' ? 'fc-flow 1s linear infinite' :
    animation === 'reverse' ? 'fc-flow-rev 1s linear infinite' :
    animation === 'pulse' ? 'fc-pulse 1.2s ease-in-out infinite' :
    undefined;
  const glow = animation === 'glow';
  const isDouble = lineStyle === 'double';

  // Posiciona labels de interface bem perto do nó (22px ao longo da linha) e
  // levemente deslocados perpendicularmente, pra não colidir com a caixa.
  const seg = (a: Pt, b: Pt) => {
    const dx = b.x - a.x, dy = b.y - a.y;
    const len = Math.max(1, Math.hypot(dx, dy));
    return { ux: dx / len, uy: dy / len };
  };
  const s1 = seg(sp, points[1]);
  const t1 = seg(tp, points[points.length - 2]);
  
  // Para evitar sobreposição, aumentamos a distância OFF se o comprimento total do cabo for suficiente,
  // ou ajustamos dinamicamente com base na proximidade.
  const totalLength = points.reduce((acc, p, idx) => idx === 0 ? 0 : acc + Math.hypot(p.x - points[idx - 1].x, p.y - points[idx - 1].y), 0);
  const OFFbase = totalLength < 160 ? Math.max(30, totalLength * 0.28) : 58;
  // Escala da fonte aumenta o card; o afastamento precisa crescer junto, senão os
  // labels colidem e a linha parece "torta". Cap em ~45% do cabo p/ não cruzar o meio.
  const fontScale = ((data as any)?.fontScale as number) ?? 1;
  // Escala só dos cards (opção à parte): card maior, afastado na mesma proporção
  const cardScale = ((data as any)?.cardScale as number) ?? 1;
  const OFF = Math.min(OFFbase * fontScale * cardScale, totalLength * 0.45);
  
  // Posição final do card = ponto na linha + deslocamento manual (arrastável)
  const srcLabelPos = { x: sp.x + s1.ux * OFF + (localSrcOff?.x ?? 0), y: sp.y + s1.uy * OFF + (localSrcOff?.y ?? 0) };
  const tgtLabelPos = { x: tp.x + t1.ux * OFF + (localTgtOff?.x ?? 0), y: tp.y + t1.uy * OFF + (localTgtOff?.y ?? 0) };

  // ── Drag de waypoint ──
  const onWpDown = (idx: number) => (e: React.PointerEvent) => {
    e.stopPropagation();
    (e.target as Element).setPointerCapture(e.pointerId);
    dragWp.current = idx;
  };
  const onWpMove = (e: React.PointerEvent) => {
    if (dragWp.current === null) return;
    const f = screenToFlowPosition({ x: e.clientX, y: e.clientY });
    const idx = dragWp.current;
    let nx = Math.round(f.x);
    let ny = Math.round(f.y);
    // Snap magnético: alinha com os pontos vizinhos (segmentos orto perfeitos)
    const SNAP = 10;
    const prev = idx === 0 ? sp : localWp[idx - 1];
    const next = idx === localWp.length - 1 ? tp : localWp[idx + 1];
    for (const nb of [prev, next]) {
      if (!nb) continue;
      if (Math.abs(nx - nb.x) <= SNAP) nx = Math.round(nb.x);
      if (Math.abs(ny - nb.y) <= SNAP) ny = Math.round(nb.y);
    }
    setLocalWp((c) => { const n = [...c]; n[idx] = { x: nx, y: ny }; return n; });
  };
  const onWpUp = (e: React.PointerEvent) => {
    if (dragWp.current === null) return;
    (e.target as Element).releasePointerCapture?.(e.pointerId);
    dragWp.current = null;
    setLocalWp((c) => { setEdgeWaypoints(id, c); return c; });
  };
  const onWpDbl = (idx: number) => (e: React.MouseEvent) => {
    if (!editMode) return;
    e.stopPropagation();
    const n = localWp.filter((_, i) => i !== idx);
    setLocalWp(n); setEdgeWaypoints(id, n);
  };

  // ── Drag das âncoras (endpoints) ──
  const onEndDown = (which: 'source' | 'target') => (e: React.PointerEvent) => {
    e.stopPropagation();
    (e.target as Element).setPointerCapture(e.pointerId);
    dragEnd.current = which;
  };
  const onEndMove = (e: React.PointerEvent) => {
    if (!dragEnd.current) return;
    const f = screenToFlowPosition({ x: e.clientX, y: e.clientY });
    const origem = dragEnd.current === 'source';
    const node = origem ? sourceNode : targetNode;
    // Na borda, em qualquer ponto; com ímã pro ponto vizinho da rota (o
    // primeiro/último waypoint ou a outra ponta) — encaixa a linha reta.
    const vizinho = origem ? (localWp[0] ?? tp) : (localWp[localWp.length - 1] ?? sp);
    const a = ancoraNaBorda(caixaDoNo(node), f, vizinho, imaNoZoom(getZoom()));
    if (origem) setLocalSrcA(a); else setLocalTgtA(a);
  };
  const onEndUp = (e: React.PointerEvent) => {
    if (!dragEnd.current) return;
    (e.target as Element).releasePointerCapture?.(e.pointerId);
    const which = dragEnd.current;
    dragEnd.current = null;
    const a = which === 'source' ? localSrcA : localTgtA;
    if (a) setEdgeAnchor(id, which, a);
  };

  // ── Drag dos cards de interface (modo edição) ──
  const onLabelDown = (which: 'source' | 'target') => (e: React.PointerEvent) => {
    if (!editMode) return;
    e.stopPropagation();
    (e.target as Element).setPointerCapture(e.pointerId);
    const f = screenToFlowPosition({ x: e.clientX, y: e.clientY });
    dragLabel.current = {
      which,
      startPointer: f,
      startOff: (which === 'source' ? localSrcOff : localTgtOff) ?? { x: 0, y: 0 },
    };
  };
  const onLabelMove = (e: React.PointerEvent) => {
    const d = dragLabel.current;
    if (!d) return;
    const f = screenToFlowPosition({ x: e.clientX, y: e.clientY });
    const off = {
      x: Math.round(d.startOff.x + f.x - d.startPointer.x),
      y: Math.round(d.startOff.y + f.y - d.startPointer.y),
    };
    if (d.which === 'source') setLocalSrcOff(off); else setLocalTgtOff(off);
  };
  const onLabelUp = (e: React.PointerEvent) => {
    const d = dragLabel.current;
    if (!d) return;
    (e.target as Element).releasePointerCapture?.(e.pointerId);
    dragLabel.current = null;
    const off = d.which === 'source' ? localSrcOff : localTgtOff;
    if (off) setEdgeData(id, d.which === 'source' ? { sourceLabelOffset: off } : { targetLabelOffset: off });
  };

  // Duplo-clique na linha → adiciona waypoint no segmento mais próximo
  const onPathDbl = (e: React.MouseEvent) => {
    if (!editMode) return;
    e.stopPropagation();
    const f = screenToFlowPosition({ x: e.clientX, y: e.clientY });
    const click = { x: Math.round(f.x), y: Math.round(f.y) };
    let bestSeg = 0, best = Infinity;
    for (let i = 0; i < points.length - 1; i++) {
      const d = distToSegment(click, points[i], points[i + 1]);
      if (d < best) { best = d; bestSeg = i; }
    }
    const n = [...localWp];
    n.splice(bestSeg, 0, click);
    setLocalWp(n); setEdgeWaypoints(id, n);
  };

  const hasSearch = !!data?.searchQuery;
  const q = data?.searchQuery?.toLowerCase() || '';
  const matchesSearch = hasSearch && (
    (data?.sourceInterface?.toLowerCase().includes(q)) ||
    (data?.targetInterface?.toLowerCase().includes(q)) ||
    (data?.sourceIp?.toLowerCase().includes(q)) ||
    (data?.targetIp?.toLowerCase().includes(q))
  );
  
  // Opacidade: busca sem match (0.15) > nó adjacente down/apagado (0.35) > normal
  const fade = hasSearch && !matchesSearch;
  const dimmed = !!data?.dimmed;
  const edgeOpacity = fade ? 0.15 : dimmed ? 0.35 : 1;
  const isGlowingSearch = hasSearch && matchesSearch;

  // Potência óptica avaliada contra os limiares reais da interface (Zabbix)
  const srcTxLevel = evalOptical(data?.sourceDomTxPower, txThresholds(data?.sourceOpticThresholds));
  const srcRxLevel = evalOptical(data?.sourceDomRxPower, rxThresholds(data?.sourceOpticThresholds));
  const tgtTxLevel = evalOptical(data?.targetDomTxPower, txThresholds(data?.targetOpticThresholds));
  const tgtRxLevel = evalOptical(data?.targetDomRxPower, rxThresholds(data?.targetOpticThresholds));

  return (
    <g style={{ opacity: edgeOpacity, transition: 'opacity 0.2s ease-in-out' }}>
      {/* Halo: status down, selecionado, animação glow ou pulse. No pulse é o
          halo que respira: a linha só cai a 75% — a 40%, como era, o link
          DOWN sumia do fundo metade do tempo (1,7:1).
          Sem filter: blur. No Safari cada halo desfocado virava uma imagem à
          parte do tamanho da caixa da linha × zoom² × DPR, redesenhada a cada
          quadro da animação: no iPhone, 10 links down passavam de 50 MB com
          zoom 0,76 (e o zoom vai a 4) e o Safari matava a aba — a página
          "reiniciava" ao dar zoom. O desfoque era de 2–4 px do mapa, menos de
          1 px na tela no zoom de abertura: não fazia falta. */}
      {(status === 'down' || selected || glow || isGlowingSearch || animation === 'pulse') && (
        <path
          className="fc-halo"
          d={edgePath}
          fill="none"
          stroke={isGlowingSearch ? '#3b82f6' : color}
          strokeWidth={strokeWidth + (glow || isGlowingSearch ? 10 : 6)}
          strokeOpacity={glow || isGlowingSearch ? 0.4 : 0.25}
          strokeLinecap="round"
          strokeLinejoin="round"
          style={{
            animation: (glow || isGlowingSearch) ? 'fc-glow 1.6s ease-in-out infinite'
              : animation === 'pulse' ? 'fc-halo 1.2s ease-in-out infinite' : undefined,
          }}
        />
      )}

      {/* Hitbox p/ click/hover/duplo-clique */}
      <path
        d={edgePath}
        fill="none"
        stroke="transparent"
        strokeWidth={Math.max(22, strokeWidth + 16)}
        style={{ cursor: editMode ? 'copy' : 'pointer' }}
        className="react-flow__edge-interaction"
        onDoubleClick={onPathDbl}
      />

      {/* Path central invisível com id (React Flow usa internamente) */}
      <path id={id} d={edgePath} fill="none" stroke="none" style={{ pointerEvents: 'none' }} />

      {isDouble ? (
        // Traçado duplo: duas raias paralelas seguindo a rota. Quando animado,
        // cada uma corre num sentido (uma indo, outra voltando = bidirecional).
        // O offset por interseção de segmentos mantém os cantos limpos.
        (() => {
          const active = animation !== 'none';
          const sep = Math.max(3, strokeWidth * 0.8);
          const strandW = Math.max(2, strokeWidth * 0.6);
          const dash = active ? '12 9' : '0';
          // Rota como polilinha: reta usa os pontos; ortogonal insere o canto em 90°.
          let route: Pt[] = points;
          if (pathType === 'step') {
            route = [points[0]];
            for (let i = 0; i < points.length - 1; i++) {
              const A = points[i], B = points[i + 1];
              const dx = Math.abs(B.x - A.x), dy = Math.abs(B.y - A.y);
              if (dx > 0.5 && dy > 0.5) {
                const goHoriz = dx >= dy;
                const sh = data?.flipBends ? !goHoriz : goHoriz;
                route.push(sh ? { x: B.x, y: A.y } : { x: A.x, y: B.y });
              }
              route.push(B);
            }
          }
          const pathA = ptsToPath(offsetPolyline(route, sep));
          const pathB = ptsToPath(offsetPolyline(route, -sep));
          return (
            <>
              {active && [pathA, pathB].map((d, i) => (
                <path key={i} className="fc-duplo" d={d} fill="none" stroke={color} strokeOpacity={TRILHO}
                  strokeWidth={strandW} strokeLinejoin="round" style={{ pointerEvents: 'none' }} />
              ))}
              <path
                className="fc-duplo"
                d={pathA}
                fill="none"
                stroke={color}
                strokeWidth={strandW}
                strokeDasharray={dash}
                strokeLinecap={round ? 'round' : 'butt'}
                strokeLinejoin="round"
                style={{ animation: active ? 'fc-flow 1s linear infinite' : undefined, pointerEvents: 'none' }}
              />
              <path
                className="fc-duplo"
                d={pathB}
                fill="none"
                stroke={color}
                strokeWidth={strandW}
                strokeDasharray={dash}
                strokeLinecap={round ? 'round' : 'butt'}
                strokeLinejoin="round"
                style={{ animation: active ? 'fc-flow-rev 1s linear infinite' : undefined, pointerEvents: 'none' }}
              />
            </>
          );
        })()
      ) : (
        // Linha simples
        <>
          {needsDash && styleDash === '0' && (
            <path d={edgePath} fill="none" stroke={color} strokeOpacity={TRILHO} strokeWidth={strokeWidth} style={{ pointerEvents: 'none' }} />
          )}
          <path
            d={edgePath}
            fill="none"
            stroke={color}
            strokeWidth={strokeWidth}
            strokeDasharray={dashArray}
            strokeLinecap={round ? 'round' : 'butt'}
            style={{ animation: animCss, pointerEvents: 'none' }}
          />
        </>
      )}

      <EdgeLabelRenderer>
        {editMode && (
          <>
            {/* Âncoras (endpoints) — arraste para escolher onde a linha encosta */}
            <EndpointDot pt={sp} color="#f59e0b" onDown={onEndDown('source')} onMove={onEndMove} onUp={onEndUp} title="Arraste para mover a conexão no nó de origem" />
            <EndpointDot pt={tp} color="#f59e0b" onDown={onEndDown('target')} onMove={onEndMove} onUp={onEndUp} title="Arraste para mover a conexão no nó de destino" />
            {/* Waypoints */}
            {localWp.map((wp, idx) => (
              <div
                key={idx}
                onPointerDown={onWpDown(idx)}
                onPointerMove={onWpMove}
                onPointerUp={onWpUp}
                onDoubleClick={onWpDbl(idx)}
                className="nodrag nopan"
                title="Arraste para dobrar • duplo-clique para remover"
                style={{
                  position: 'absolute',
                  transform: `translate(-50%, -50%) translate(${wp.x}px, ${wp.y}px)`,
                  width: 14, height: 14, borderRadius: '50%',
                  background: '#3b82f6', border: '2px solid #dbeafe',
                  cursor: 'grab', pointerEvents: 'all', zIndex: 20,
                }}
              />
            ))}
          </>
        )}

        {data?.sourceInterface && showSourceCard && (!publico || (!!data.showTrafficBox && !data.hideTrafficBox)) && (
          <IfLabel
            text={publico ? '' : data.sourceInterface}
            ip={data.showIp && !publico ? data.sourceIp : undefined}
            errors={publico ? undefined : data.sourceErrors}
            tx={data.sourceTrafficUp}
            rx={data.sourceTrafficDown}
            speed={data.linkSpeed}
            // Público: sem o selo DCO (só tráfego e a velocidade do link — pedido do João, 13/12/2026)
            dco={!publico && !!data.dco}
            domTx={data.sourceDomTxPower}
            domRx={data.sourceDomRxPower}
            footer={publico ? 'speed' : (data.labelFooter ?? 'speed')}
            x={srcLabelPos.x}
            y={srcLabelPos.y}
            color={color}
            textColor={textColor}
            pal={pal}
            escala={cardScale}
            showTraffic={!!data.showTrafficBox && !data.hideTrafficBox}
            shortIpv6={!!data.shortIpv6}
            draggable={editMode}
            onDragDown={onLabelDown('source')}
            onDragMove={onLabelMove}
            onDragUp={onLabelUp}
            onOpenDetails={!editMode && openLinkDetails ? () => openLinkDetails(id, 'source') : undefined}
            onHover={!editMode && hoverLink ? (e) => hoverLink(id, 'source', e.clientX, e.clientY) : undefined}
            onHoverEnd={!editMode && unhoverLink ? unhoverLink : undefined}
            dim={dimmed}
            txLevel={srcTxLevel}
            rxLevel={srcRxLevel}
          />
        )}
        {data?.targetInterface && showTargetCard && (!publico || (!!data.showTrafficBox && !data.hideTrafficBox)) && (
          <IfLabel
            text={publico ? '' : data.targetInterface}
            ip={data.showIp && !publico ? data.targetIp : undefined}
            errors={publico ? undefined : data.targetErrors}
            tx={data.targetTrafficUp}
            rx={data.targetTrafficDown}
            speed={data.linkSpeed}
            // Público: sem o selo DCO (só tráfego e a velocidade do link — pedido do João, 13/12/2026)
            dco={!publico && !!data.dco}
            domTx={data.targetDomTxPower}
            domRx={data.targetDomRxPower}
            footer={publico ? 'speed' : (data.labelFooter ?? 'speed')}
            x={tgtLabelPos.x}
            y={tgtLabelPos.y}
            color={color}
            textColor={textColor}
            pal={pal}
            escala={cardScale}
            showTraffic={!!data.showTrafficBox && !data.hideTrafficBox}
            shortIpv6={!!data.shortIpv6}
            draggable={editMode}
            onDragDown={onLabelDown('target')}
            onDragMove={onLabelMove}
            onDragUp={onLabelUp}
            onOpenDetails={!editMode && openLinkDetails ? () => openLinkDetails(id, 'target') : undefined}
            onHover={!editMode && hoverLink ? (e) => hoverLink(id, 'target', e.clientX, e.clientY) : undefined}
            onHoverEnd={!editMode && unhoverLink ? unhoverLink : undefined}
            dim={dimmed}
            txLevel={tgtTxLevel}
            rxLevel={tgtRxLevel}
          />
        )}
      </EdgeLabelRenderer>
    </g>
  );
};

const EndpointDot: React.FC<{
  pt: Pt; color: string; title: string;
  onDown: (e: React.PointerEvent) => void;
  onMove: (e: React.PointerEvent) => void;
  onUp: (e: React.PointerEvent) => void;
}> = ({ pt, color, title, onDown, onMove, onUp }) => (
  <div
    onPointerDown={onDown}
    onPointerMove={onMove}
    onPointerUp={onUp}
    title={title}
    className="nodrag nopan"
    style={{
      position: 'absolute',
      transform: `translate(-50%, -50%) translate(${pt.x}px, ${pt.y}px)`,
      width: 13, height: 13, borderRadius: 3,
      background: color, border: '2px solid #fde68a',
      cursor: 'grab', pointerEvents: 'all', zIndex: 21,
    }}
  />
);

/** Selo "DCO" (óptica coerente, ZR/ZR+): texto, não só cor — o violeta não é
 *  cor de status em lugar nenhum do mapa. */
export const SeloDco: React.FC<{ pal: Palette }> = ({ pal }) => (
  <span
    title="Óptica coerente (DCO): módulo ZR/ZR+ na porta do roteador"
    style={{ marginLeft: 4, padding: '0 3px', borderRadius: 3, border: `1px solid ${pal.dco}`, color: pal.dco, fontWeight: 700, fontSize: '0.92em', letterSpacing: '.04em' }}
  >
    DCO
  </span>
);

const IfLabel: React.FC<{
  text: string;
  ip?: string;
  errors?: number;
  tx?: number;
  rx?: number;
  speed?: number;
  /** Enlace DCO (óptica coerente): selo no rodapé */
  dco?: boolean;
  /** Potência óptica DOM do lado deste card (dBm) */
  domTx?: number;
  domRx?: number;
  /** O que mostrar no rodapé do card */
  footer?: LabelFooter;
  x: number;
  y: number;
  /** Cor da linha: borda do card */
  color: string;
  /** A mesma cor num tom legível sobre o card: nome da interface */
  textColor: string;
  pal: Palette;
  showTraffic: boolean;
  /** Modo edição: card arrastável (reposicionamento manual) */
  draggable?: boolean;
  onDragDown?: (e: React.PointerEvent) => void;
  onDragMove?: (e: React.PointerEvent) => void;
  onDragUp?: (e: React.PointerEvent) => void;
  /** Abrevia o IPv6 no card ("2001:db8…:14"); completo no título e ao copiar */
  shortIpv6?: boolean;
  /** Fora do modo edição: clique abre o modal com os detalhes desta interface */
  onOpenDetails?: () => void;
  /** Hover → tooltip deste lado específico */
  onHover?: (e: React.MouseEvent) => void;
  onHoverEnd?: () => void;
  /** Apagado (nó adjacente down): card esmaecido junto com a linha */
  dim?: boolean;
  /** Avaliação da potência contra os limiares reais (colore e marca ⚠) */
  txLevel?: OpticalLevel;
  rxLevel?: OpticalLevel;
  /** Escala só dos cards (PanelOptions.cardScale) */
  escala?: number;
}> = ({ text, ip, errors, tx, rx, speed, dco, domTx, domRx, footer = 'speed', x, y, color, textColor, pal, showTraffic, shortIpv6, draggable, onDragDown, onDragMove, onDragUp, onOpenDetails, onHover, onHoverEnd, dim, txLevel, rxLevel, escala = 1 }) => {
  // Copiar por endereço (IPv4 e IPv6 são linhas separadas no card)
  const [copiedIdx, copiar] = useCopiado<number>();
  const copyAddr = (addr: string, idx: number) => (e: React.MouseEvent) => {
    e.stopPropagation(); // não abrir o modal ao copiar IP
    copiar(addr, idx);
  };

  // Nada a mostrar (modo público num link sem tráfego medido): sem caixa vazia
  if (!text && !ip && !(showTraffic && (tx !== undefined || rx !== undefined))) return null;

  return (
    <div
      className={draggable ? 'nodrag nopan' : undefined}
      onPointerDown={draggable ? onDragDown : undefined}
      onPointerMove={draggable ? onDragMove : undefined}
      onPointerUp={draggable ? onDragUp : undefined}
      onClick={!draggable && onOpenDetails ? (e) => { e.stopPropagation(); onOpenDetails(); } : undefined}
      onMouseEnter={!draggable ? onHover : undefined}
      onMouseMove={!draggable ? onHover : undefined}
      onMouseLeave={!draggable ? onHoverEnd : undefined}
      title={draggable ? 'Arraste para reposicionar o card' : undefined}
      style={{
        position: 'absolute',
        transform: `translate(-50%, -50%) translate(${x}px, ${y}px)`,
        opacity: dim ? 0.35 : 1,
        cursor: draggable ? 'grab' : (onOpenDetails ? 'pointer' : undefined),
        // em (não px): acompanha a opção "Escala da fonte" do painel (TV de NOC),
        // vezes a "Escala dos cards". Setas (↓/↑) no lugar de "In/Out" liberam
        // espaço → fonte um pouco maior. 0,84 (era 0,74): no zoom que enquadra
        // o mapa inteiro, o texto do card ficava com 6–8 px na tela.
        fontSize: `${0.84 * escala}em`,
        color: textColor,
        // A fonte do Grafana (Inter), com algarismos de largura fixa pros
        // valores alinharem. A `monospace` do sistema (Consolas no Windows,
        // Courier no iPhone) tem traço fino e letra baixa: com 6–8 px na tela,
        // no zoom do mapa inteiro, os números borravam.
        fontFamily: 'inherit',
        fontVariantNumeric: 'tabular-nums',
        // Opaco: com 5% de transparência o fundo claro vazava e derrubava o
        // contraste do texto do card no tema claro.
        background: pal.surface,
        // Lateral mais justa que a 0,65 de antes: com a fonte maior, os cards
        // que já ficavam lado a lado começavam a se encostar.
        padding: '0.3em 0.45em',
        borderRadius: 4,
        pointerEvents: 'all', // Permitir clique
        whiteSpace: 'nowrap',
        fontWeight: 600,
        // 1,5 px do mapa (era 1): no zoom do mapa inteiro, 1 px virava menos de
        // meio pixel na tela e a cor do link quase não aparecia na borda.
        border: `1.5px solid ${color}`,
        zIndex: 8,
        display: 'flex',
        flexDirection: 'column',
        alignItems: 'center',
        boxShadow: `0 2px 6px ${pal.shadow}`,
        lineHeight: 1.15,
      }}
    >
      {/* Sem título no modo público: o nome da interface fica fora da página */}
      {text && (
        <div style={{ display: 'flex', alignItems: 'center', gap: 3, fontWeight: 'bold' }}>
          <span>{text}</span>
          {!!errors && errors > 0 && (
            <span title={`${errors} erros na interface`} style={{ cursor: 'help', fontSize: '1.2em' }}>⚠️</span>
          )}
        </div>
      )}
      {ip && splitIps(ip).map((addr, idx) => (
        // IPv4 na primeira linha, IPv6 (mais longo) menor na linha de baixo.
        // O IPv6 é normalizado (e abreviado, se a opção estiver ligada) só na
        // exibição: o título e o clique de copiar entregam o endereço inteiro.
        <span
          key={idx}
          onClick={copyAddr(addr, idx)}
          title={addr}
          style={{
            color: copiedIdx === idx ? pal.ok : pal.ip,
            fontSize: idx === 0 ? '0.9em' : '0.78em',
            marginTop: idx === 0 ? 2 : 1,
            cursor: 'pointer',
            background: copiedIdx === idx ? 'rgba(74, 222, 128, 0.1)' : 'transparent',
            padding: '1px 3px',
            borderRadius: 2,
            transition: 'all 0.2s',
          }}
        >
          {copiedIdx === idx ? 'Copiado!' : (shortIpv6 ? shortenIpv6(addr) : canonicalizeIpv6(addr))}
        </span>
      ))}
      {showTraffic && (tx !== undefined || rx !== undefined) && (
        <div style={{
          // O divisor só separa o tráfego do que vem em cima (nome, IP)
          ...(text || ip ? { borderTop: `1px solid ${pal.divider}`, marginTop: 3, paddingTop: 3 } : {}),
          display: 'flex', flexDirection: 'column', gap: 1, fontSize: '0.95em', width: '100%',
        }}>
          {/* Só a seta na cor do sentido (↓ verde, ↑ azul), no tom vivo; o
              número na cor do texto, a 16–18:1 do card. Pintado de verde/azul,
              o número ficava a 7–9:1 — e em letra miúda é o contraste que
              decide a leitura. */}
          <div style={{ color: pal.text, display: 'flex', justifyContent: 'space-between', gap: 6, fontWeight: 700 }}>
            <span style={{ color: pal.setaIn }}>↓</span> <span>{formatBitsPerSec(tx)}</span>
          </div>
          <div style={{ color: pal.text, display: 'flex', justifyContent: 'space-between', gap: 6, fontWeight: 700 }}>
            <span style={{ color: pal.setaOut }}>↑</span> <span>{formatBitsPerSec(rx)}</span>
          </div>
          {(footer === 'speed' || footer === 'both') && speed !== undefined && (
            <div style={{ color: pal.textMuted, fontSize: '0.88em', borderTop: `1px dashed ${pal.divider}`, marginTop: 2, paddingTop: 2, textAlign: 'center' }}>
              {formatCapacidade(speed)}{dco && <SeloDco pal={pal} />}
            </div>
          )}
          {dco && !((footer === 'speed' || footer === 'both') && speed !== undefined) && (
            <div style={{ borderTop: `1px dashed ${pal.divider}`, marginTop: 2, paddingTop: 2, textAlign: 'center' }}><SeloDco pal={pal} /></div>
          )}
          {(footer === 'fiber' || footer === 'both') && (domTx !== undefined || domRx !== undefined) && (
            // Cores de identidade (Tx verde/Rx azul) preservadas; warn/alarm sobrescrevem
            <div style={{ borderTop: `1px dashed ${pal.divider}`, marginTop: 2, paddingTop: 2, display: 'flex', flexDirection: 'column', gap: 1, fontSize: '0.94em' }}>
              <div style={{ color: txLevel === 'alarm' ? pal.alarm : txLevel === 'warn' ? pal.warn : pal.tx, display: 'flex', justifyContent: 'space-between', gap: 4 }}>
                <span>Tx{txLevel === 'warn' || txLevel === 'alarm' ? ' ⚠' : ''}</span>
                <span>{domTx !== undefined ? `${domTx.toFixed(2)} dBm` : '—'}</span>
              </div>
              <div style={{ color: rxLevel === 'alarm' ? pal.alarm : rxLevel === 'warn' ? pal.warn : pal.rx, display: 'flex', justifyContent: 'space-between', gap: 4 }}>
                <span>Rx{rxLevel === 'warn' || rxLevel === 'alarm' ? ' ⚠' : ''}</span>
                <span>{domRx !== undefined ? `${domRx.toFixed(2)} dBm` : '—'}</span>
              </div>
            </div>
          )}
        </div>
      )}
    </div>
  );
};
