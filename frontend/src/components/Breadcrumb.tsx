import React from 'react';

export interface Crumb {
  label: string;
  onClick?: () => void;
}

interface Props {
  items: Crumb[];
  className?: string;
}

/** Editorial breadcrumb trail (Lattice). Last item renders as current. */
const Breadcrumb: React.FC<Props> = ({ items, className }) => (
  items.length < 2 ? null : <nav className={`lat-breadcrumb ${className || ''}`} aria-label="Breadcrumb">
    {items.map((c, i) => {
      const isLast = i === items.length - 1;
      return (
        <React.Fragment key={i}>
          {i > 0 && <span className="lat-breadcrumb__sep">/</span>}
          {isLast || !c.onClick ? (
            <span className="lat-breadcrumb__current" title={c.label}>{c.label}</span>
          ) : (
            <button className="lat-breadcrumb__link" title={c.label} onClick={c.onClick}>{c.label}</button>
          )}
        </React.Fragment>
      );
    })}
  </nav>
);

export default Breadcrumb;
