// module.ts — Entry point do plugin.

import { PanelPlugin } from '@grafana/data';
import { TopologyPanel } from './components/TopologyPanel';
import { LegendaEditor } from './components/LegendaEditor';
import { PanelOptions, DEFAULT_OPTIONS } from './types';

export const plugin = new PanelPlugin<PanelOptions>(TopologyPanel)
  .setNoPadding()
  .setPanelOptions((builder) => {
    builder
      .addBooleanSwitch({
        path: 'editMode',
        name: 'Modo edição',
        description: 'Arrastar nós, ligar equipamentos e abrir os editores. Só vale aqui no editor do painel: no dashboard o mapa é sempre de visualização, mesmo com esta opção ligada.',
        defaultValue: DEFAULT_OPTIONS.editMode,
        category: ['Edição'],
      })
      .addBooleanSwitch({
        path: 'publicMode',
        name: 'Modo público (internet)',
        description: 'Só tráfego, status e capacidade. Esconde IPs, nomes de interface, causa do status, botões, testes de rede e links, e nada abre ao clicar. Use numa cópia do dashboard dedicada à página pública.',
        defaultValue: DEFAULT_OPTIONS.publicMode,
        category: ['Edição'],
      })
      .addRadio({
        path: 'theme',
        name: 'Tema',
        description: 'Seguir o Grafana: o mapa fica claro ou escuro junto com o Grafana. Dark fixo é o recomendado para NOC TVs.',
        defaultValue: DEFAULT_OPTIONS.theme,
        settings: {
          options: [
            { value: 'auto', label: 'Seguir o Grafana' },
            { value: 'dark', label: 'Dark' },
            { value: 'light', label: 'Light' },
          ],
        },
        category: ['Visual'],
      })
      .addSliderInput({
        path: 'fontScale',
        name: 'Escala da fonte',
        description: 'Aumenta tudo proporcionalmente — útil para TVs grandes. Os equipamentos crescem junto e as rotas desenhadas à mão podem entortar; para só deixar os cards maiores, use a escala dos cards.',
        defaultValue: DEFAULT_OPTIONS.fontScale,
        settings: { min: 0.6, max: 2.5, step: 0.1 },
        category: ['Visual'],
      })
      .addSliderInput({
        path: 'cardScale',
        name: 'Escala dos cards',
        description: 'Só os cards de tráfego dos links — não mexe nos equipamentos nem nas rotas.',
        defaultValue: DEFAULT_OPTIONS.cardScale,
        settings: { min: 0.8, max: 2, step: 0.1 },
        category: ['Visual'],
      })
      .addBooleanSwitch({
        path: 'fitView',
        name: 'Ajustar ao painel',
        description: 'Auto-zoom para caber tudo. Desativado automaticamente em modo edição.',
        defaultValue: DEFAULT_OPTIONS.fitView,
        category: ['Visual'],
      })
      .addRadio({
        path: 'fitMode',
        name: 'Enquadramento',
        description: 'Inteiro: o mapa todo cabe no painel. Preencher a largura: o desenho cresce em direção à largura toda; corta só a margem vazia em cima e embaixo, nunca um equipamento (o botão ⛶ alterna para o mapa inteiro com margem).',
        defaultValue: DEFAULT_OPTIONS.fitMode,
        settings: { options: [{ value: 'inteiro', label: 'Inteiro' }, { value: 'largura', label: 'Preencher a largura' }] },
        showIf: (o) => o.fitView,
        category: ['Visual'],
      })
      .addBooleanSwitch({
        path: 'animateLinks',
        name: 'Animar links',
        description: 'Luz correndo nas arestas ativas. No iPhone/iPad fica sempre desligada: lá a animação fazia a página recarregar ao dar zoom.',
        defaultValue: DEFAULT_OPTIONS.animateLinks,
        category: ['Visual'],
      })
      .addBooleanSwitch({
        path: 'showLegend',
        name: 'Mostrar legenda',
        defaultValue: DEFAULT_OPTIONS.showLegend,
        category: ['Visual'],
      })
      .addCustomEditor({
        id: 'legendItems',
        path: 'legendItems',
        name: 'Itens da legenda',
        description: 'O texto e a cor de cada linha da legenda. Adicione quantas cores quiser — por exemplo, a cor que você usa nas regras de um tipo de link.',
        editor: LegendaEditor,
        showIf: (o) => o.showLegend,
        category: ['Visual'],
      })
      .addBooleanSwitch({
        path: 'showMinimap',
        name: 'Mostrar minimap',
        defaultValue: DEFAULT_OPTIONS.showMinimap,
        category: ['Visual'],
      })
      .addBooleanSwitch({
        path: 'dimLinksOnNodeDown',
        name: 'Nó down derruba os links',
        description:
          'Equipamento down (pelo binding de status/ping) derruba os links ligados ' +
          'a ele, com a causa "equipamento sem resposta". Desligue se preferir que ' +
          'cada link dependa só do próprio operStatus.',
        defaultValue: DEFAULT_OPTIONS.dimLinksOnNodeDown,
        category: ['Visual'],
      })
      .addRadio({
        path: 'iconColorMode',
        name: 'Cor dos equipamentos',
        description:
          'Como a cor do ícone acompanha o status. "Normal azul" deixa o mapa calmo e só ' +
          'colore o que tem problema; "Cor do status" pinta tudo de verde/âmbar/vermelho; ' +
          '"Sempre azul" mantém o ícone fixo e mostra o status só na moldura e no ponto.',
        defaultValue: DEFAULT_OPTIONS.iconColorMode,
        settings: {
          options: [
            { value: 'c', label: 'Normal azul' },
            { value: 'b', label: 'Cor do status' },
            { value: 'a', label: 'Sempre azul' },
          ],
        },
        category: ['Visual'],
      })
      .addBooleanSwitch({
        path: 'shortenIpv6',
        name: 'Abreviar IPv6 nos cards',
        description:
          'Mostra "2001:db8…:14" em vez do endereço inteiro — os cards ficam bem ' +
          'mais estreitos e param de se sobrepor. O endereço completo continua no ' +
          'modal, no título ao passar o mouse e ao copiar. Desligue se você tiver ' +
          'interfaces que só se distinguem pelo miolo do endereço.',
        defaultValue: DEFAULT_OPTIONS.shortenIpv6,
        category: ['Visual'],
      })
      .addColorPicker({
        path: 'downColor',
        name: 'Cor do link DOWN',
        description: 'Vale para o mapa inteiro; cada link pode sobrescrever no editor.',
        defaultValue: DEFAULT_OPTIONS.downColor,
        category: ['Visual'],
      })
      .addSelect({
        path: 'downLineStyle',
        name: 'Traçado do link DOWN',
        defaultValue: DEFAULT_OPTIONS.downLineStyle,
        settings: {
          options: [
            { value: 'solid', label: 'Sólido' },
            { value: 'dashed', label: 'Tracejado' },
            { value: 'dotted', label: 'Pontilhado' },
            { value: 'double', label: 'Duplo' },
          ],
        },
        category: ['Visual'],
      })
      .addSelect({
        path: 'downAnimation',
        name: 'Animação do link DOWN',
        description:
          'Pulsar/brilhar chamam atenção sem simular movimento. Fluxo e fluxo reverso ' +
          'imitam bits andando — num link caído passam a impressão de tráfego passando.',
        defaultValue: DEFAULT_OPTIONS.downAnimation,
        settings: {
          options: [
            { value: 'pulse', label: 'Pulsar (recomendado)' },
            { value: 'glow', label: 'Brilhar' },
            { value: 'none', label: 'Nenhuma' },
            { value: 'flow', label: 'Fluxo (simula tráfego)' },
            { value: 'reverse', label: 'Fluxo reverso (simula tráfego)' },
          ],
        },
        category: ['Visual'],
      })
      .addNumberInput({
        path: 'downConfirmCycles',
        name: 'Ciclos para confirmar queda',
        description:
          'Quantas atualizações seguidas uma métrica precisa falhar antes do mapa ' +
          'pintar de vermelho. Ping perdido, coleta atrasada e resposta parcial do ' +
          'datasource somem no ciclo seguinte — sem isso cada um pisca o mapa à toa. ' +
          'A recuperação continua imediata. 1 desativa (queda aparece na hora).',
        defaultValue: DEFAULT_OPTIONS.downConfirmCycles,
        settings: { min: 1, max: 10, step: 1 },
        category: ['Dados'],
      })
      .addNumberInput({
        path: 'staleThresholdSec',
        name: 'Limite de obsolescência (s)',
        description:
          'Segundos sem atualização para uma métrica ser considerada obsoleta (o status cai). ' +
          'A tolerância real respeita o intervalo de cada série. 0 desativa a checagem.',
        defaultValue: DEFAULT_OPTIONS.staleThresholdSec,
        settings: { min: 0, step: 10 },
        category: ['Dados'],
      })
      .addTextInput({
        path: 'globalpingToken',
        name: 'Token do Globalping (opcional)',
        description:
          'Aumenta a cota dos testes de rede (500/h + créditos; sem token: 250/h por IP). ' +
          'Crie grátis em dash.globalping.io. Atenção: fica visível no JSON do dashboard.',
        defaultValue: DEFAULT_OPTIONS.globalpingToken,
        category: ['Dados'],
      });
    return builder;
  });
