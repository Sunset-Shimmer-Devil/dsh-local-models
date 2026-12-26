window.__ModuleLoader__.load({
  id: 'dsh-local-model-badges',
  factory(require) {
    const React = require('react');
    const h = React.createElement;
    const Fragment = React.Fragment;

    // 本机 Ollama 模型：在模型名称前显示与 DeepSeek 官方模型「1214」徽标同样式的标签。
    const LOCAL_BADGES = {
      'local-ollama': {
        'qwen3.5:4b-local': '本地版小模型 qwen',
        'deepseek-r1:8b-local': '本地版小模型 deepseek',
      },
    };

    const TAG_BASE = {
      display: 'inline-flex',
      alignItems: 'center',
      borderRadius: '999px',
      padding: '1px 8px',
      fontSize: '11px',
      lineHeight: '17px',
      fontWeight: 500,
      whiteSpace: 'nowrap',
    };

    // 与 Host 内置 Tag 的 tone 配色保持一致，但作为本插件自己的标记实现。
    const TAG_TONES = {
      neutral: {
        background: 'var(--dsw-alias-bg-module-platform)',
        color: 'var(--dsw-alias-label-secondary)',
      },
      info: {
        background: 'color-mix(in srgb, var(--dsw-alias-state-business-primary) 10%, transparent)',
        color: 'var(--dsw-alias-state-business-primary)',
      },
      success: {
        background: 'color-mix(in srgb, var(--dsw-alias-state-success-primary) 10%, transparent)',
        color: 'var(--dsw-alias-state-success-primary)',
      },
      warning: {
        background: 'color-mix(in srgb, var(--dsw-alias-state-warn-primary) 12%, transparent)',
        color: 'var(--dsw-alias-state-warn-primary)',
      },
    };

    function Badge({ tone, children }) {
      return h(
        'span',
        {
          style: { ...TAG_BASE, ...(TAG_TONES[tone] || TAG_TONES.neutral) },
        },
        children,
      );
    }

    function makeLabel(ctx) {
      return function LocalModelLabel({ provider, model, placement }) {
        const localText = LOCAL_BADGES[provider.id] && LOCAL_BADGES[provider.id][model.id];
        if (localText) {
          return h(
            Fragment,
            null,
            h(Badge, { tone: 'info' }, localText),
            ' ',
            h('span', null, model.name),
          );
        }

        if (!model.badge) return model.name;

        const badge = h(
          Badge,
          { tone: model.badge.tone },
          ctx.locale.resolveText(model.badge.text),
        );
        // 与内置模型选择器一致：触发按钮在名称前显示徽标，菜单里在名称后显示。
        return placement === 'trigger'
          ? h(Fragment, null, badge, ' ', model.name)
          : h(Fragment, null, model.name, ' ', badge);
      };
    }

    return {
      inject: ['slots', 'locale'],
      apply(ctx) {
        const LocalModelLabel = makeLabel(ctx);
        ctx.slots.inject('conversation.input.model.label', () =>
          ctx.slots.register(
            { name: 'conversation.input.model.label' },
            LocalModelLabel,
          ),
        );
      },
    };
  },
});
