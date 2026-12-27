import React from 'react';
import './forms.css';

interface ToggleProps {
  checked: boolean;
  onChange: (checked: boolean) => void;
  disabled?: boolean;
  ariaLabel?: string;
  ariaDescribedBy?: string;
  id?: string;
}

export const Toggle: React.FC<ToggleProps> = ({
  checked,
  onChange,
  disabled = false,
  ariaLabel,
  ariaDescribedBy,
  id,
}) => (
  <label className="toggle">
    <input
      id={id}
      className="toggle__input"
      type="checkbox"
      checked={checked}
      onChange={(e) => onChange(e.target.checked)}
      disabled={disabled}
      aria-label={ariaLabel}
      aria-describedby={ariaDescribedBy}
    />
    <span className="toggle__track">
      <span className="toggle__thumb" />
    </span>
  </label>
);

export default Toggle;
