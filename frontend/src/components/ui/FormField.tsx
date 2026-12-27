import React from 'react';
import './forms.css';

interface FormFieldProps {
  label?: string;
  description?: string;
  error?: string;
  icon?: React.ReactNode;
  children: React.ReactNode;
}

export const FormField: React.FC<FormFieldProps> = ({
  label,
  description,
  error,
  icon,
  children,
}) => (
  <div className="form-field">
    {label && (
      <label className="form-field__label">
        {icon}
        <span>{label}</span>
      </label>
    )}
    {description && <p className="form-field__description">{description}</p>}
    {children}
    {error && <span className="form-field__error">{error}</span>}
  </div>
);

export default FormField;
