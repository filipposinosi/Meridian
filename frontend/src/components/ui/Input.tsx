import React from 'react';
import './forms.css';

interface InputProps extends React.InputHTMLAttributes<HTMLInputElement> {
  error?: boolean;
}

export const Input: React.FC<InputProps> = ({
  className = '',
  error,
  ...props
}) => (
  <input
    className={`input ${error ? 'input--error' : ''} ${className}`.trim()}
    {...props}
  />
);

export default Input;
