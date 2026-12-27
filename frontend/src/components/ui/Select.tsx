import React from 'react';
import './forms.css';

interface SelectProps extends React.SelectHTMLAttributes<HTMLSelectElement> {
  children: React.ReactNode;
}

export const Select: React.FC<SelectProps> = ({
  className = '',
  children,
  ...props
}) => (
  <select className={`select ${className}`.trim()} {...props}>
    {children}
  </select>
);

export default Select;
