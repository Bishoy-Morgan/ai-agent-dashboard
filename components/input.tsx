import { useEffect, useRef } from "react";
import { ArrowUp, Loader2, Square } from "lucide-react";
import { Input as ShadcnInput } from "./ui/input";

interface InputProps {
  input: string;
  handleInputChange: (event: React.ChangeEvent<HTMLInputElement>) => void;
  isInitializing: boolean;
  isLoading: boolean;
  status: string;
  stop: () => void;
}

export const Input = ({
  input,
  handleInputChange,
  isInitializing,
  isLoading,
  status,
  stop,
}: InputProps) => {
  const inputRef = useRef<HTMLInputElement>(null);
  const wasBusy = useRef(false);

  const isRunning = status === "streaming" || status === "submitted";
  const busy = isLoading || isInitializing;

  // Give focus back when a run or a desktop start finishes.
  useEffect(() => {
    if (wasBusy.current && !busy) inputRef.current?.focus();
    wasBusy.current = busy;
  }, [busy]);

  const buttonBase =
    "absolute right-2 top-1/2 -translate-y-1/2 rounded-full p-2 transition-colors focus-visible:outline-2 focus-visible:outline-[#2563eb]";

  return (
    <div className="relative w-full">
      <ShadcnInput
        ref={inputRef}
        className="bg-[#111111] border border-[#1a1a1a] focus:border-[#2563eb] text-white placeholder:text-[#71717a] py-6 w-full rounded-xl pr-12 transition-colors"
        value={input}
        autoFocus
        placeholder="Tell me what to do..."
        onChange={handleInputChange}
        disabled={busy}
        aria-label="Message"
      />

      {isRunning ? (
        <button
          type="button"
          onClick={stop}
          aria-label="Stop the agent"
          title="Stop"
          className={`${buttonBase} cursor-pointer bg-[#2563eb] hover:bg-[#1d4ed8]`}
        >
          <Square className="size-4 fill-white text-white" aria-hidden />
        </button>
      ) : isInitializing ? (
        <button
          type="button"
          disabled
          aria-label="Starting the desktop"
          title="Starting the desktop"
          className={`${buttonBase} cursor-wait bg-[#1a1a1a]`}
        >
          <Loader2 className="size-4 animate-spin text-[#71717a]" aria-hidden />
        </button>
      ) : (
        <button
          type="submit"
          disabled={isLoading || !input.trim()}
          aria-label="Send"
          title="Send"
          className={`${buttonBase} bg-[#2563eb] hover:bg-[#1d4ed8] disabled:bg-[#1a1a1a] disabled:cursor-not-allowed`}
        >
          <ArrowUp className="size-4 text-white" aria-hidden />
        </button>
      )}
    </div>
  );
};