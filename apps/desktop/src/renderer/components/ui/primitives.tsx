import React from "react";

export type ButtonVariant = "primary" | "secondary" | "ghost" | "destructive" | "success";
export type ButtonSize = "sm" | "md" | "icon";

export interface ButtonProps extends React.ButtonHTMLAttributes<HTMLButtonElement> {
  variant?: ButtonVariant;
  size?: ButtonSize;
}

export const Button = React.forwardRef<HTMLButtonElement, ButtonProps>(
  ({ variant = "secondary", size = "md", className = "", type = "button", ...props }, ref) => {
    const classes = `rs-btn rs-btn-${variant} rs-btn-${size} ${className}`.trim();
    return <button ref={ref} type={type} className={classes} {...props} />;
  }
);
Button.displayName = "Button";

export type BadgeTone = "neutral" | "info" | "purple" | "success" | "warning" | "danger";

export interface BadgeProps extends React.HTMLAttributes<HTMLSpanElement> {
  tone?: BadgeTone;
}

export const Badge: React.FC<BadgeProps> = ({ tone = "neutral", className = "", ...props }) => {
  return <span className={`rs-badge rs-badge-${tone} ${className}`.trim()} {...props} />;
};

export interface InputProps extends React.InputHTMLAttributes<HTMLInputElement> {}

export const Input = React.forwardRef<HTMLInputElement, InputProps>(
  ({ className = "", ...props }, ref) => {
    return <input ref={ref} className={`rs-input ${className}`.trim()} {...props} />;
  }
);
Input.displayName = "Input";
