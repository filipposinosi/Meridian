import React from 'react';
import './Page.css';

type PageHeaderProps = {
  eyebrow?: React.ReactNode;
  title: React.ReactNode;
  subtitle?: React.ReactNode;
  actions?: React.ReactNode;
  dense?: boolean;
};

type PanelProps = React.HTMLAttributes<HTMLElement> & {
  title?: React.ReactNode;
  caption?: React.ReactNode;
  actions?: React.ReactNode;
  tone?: 'default' | 'inset' | 'ink';
};

export const PageHeader: React.FC<PageHeaderProps> = ({
  eyebrow,
  title,
  subtitle,
  actions,
  dense = false,
}) => (
  <header className={`lat-page-header ${dense ? 'lat-page-header--dense' : ''}`}>
    <div className="lat-page-header__copy">
      {eyebrow && <div className="lat-page-header__eyebrow lat-eyebrow">{eyebrow}</div>}
      <h1 className="lat-display lat-display--lg">{title}</h1>
      {subtitle && <p className="lat-page-header__subtitle">{subtitle}</p>}
    </div>
    {actions && <div className="lat-page-header__actions">{actions}</div>}
  </header>
);

export const SectionHeader: React.FC<{
  title: React.ReactNode;
  caption?: React.ReactNode;
  actions?: React.ReactNode;
}> = ({ title, caption, actions }) => (
  <div className="lat-section-header">
    <div>
      <h2 className="lat-section-head">{title}</h2>
      {caption && <div className="lat-section-caption">{caption}</div>}
    </div>
    {actions && <div className="lat-section-header__actions">{actions}</div>}
  </div>
);

export const Panel: React.FC<PanelProps> = ({
  title,
  caption,
  actions,
  tone = 'default',
  className = '',
  children,
  ...props
}) => (
  <section className={`lat-panel lat-panel--${tone} ${className}`.trim()} {...props}>
    {(title || caption || actions) && (
      <SectionHeader title={title} caption={caption} actions={actions} />
    )}
    {children}
  </section>
);
