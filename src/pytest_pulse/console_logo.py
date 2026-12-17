import io
import sys
import os
from rich.console import Console


def _console() -> Console:
    """Windows cp1252 consoles choke on the box-drawing separator (charmap).
    Wrap the real stdout in a UTF-8 decoder so ANSI escapes still reach the
    terminal/CI log; errors="replace" keeps any unencodable glyph from crashing
    (CWE-116 class encoding failure under non-UTF-8 codepages)."""
    try:
        raw = open(sys.__stdout__.fileno(), "wb", buffering=0) if sys.__stdout__ else None
    except (AttributeError, OSError, ValueError):
        raw = None
    file = io.TextIOWrapper(raw, encoding="utf-8", errors="replace", line_buffering=True,
                            write_through=True) if raw is not None else sys.stdout
    return Console(file=file, force_terminal=False)


console = _console()

LOGO_RAW = r"""                :------------                
                --------------------            
      --      ------------------------          
------      ----------------                    
-----      -------------                        
------      -----------         ---------            
 ------- --------      ------    ---------      
   ------------- ----    ----   --- -----------   
     -----------   ---    ---- ----- ------------ 
        ----------   -------     --------------
           ----------------   -----------   -----
                 -----       -----------   -----
                         -------------   ------
             -------------------------------   
               --------------------            
                  --------------"""

def animate():
    """
    Displays the Pulse Logo and title using Rich for terminal styling.
    """
    console.print("")  # Empty line for spacing
    
    # Split the logo and apply the Indigo hex color to each line
    lines = LOGO_RAW.split("\n")
    for line in lines:
        # Using #3f51b5 to match your original Indigo chalk hex
        console.print(line, style="#3f51b5")

    # Display Bold Title
    console.print("        [bold white]P L A Y W R I G H T   P U L S E   R E P O R T[/bold white]")
    
    # Display the Gray horizontal separator
    console.print("      [grey50]──────────────────────────────────────────────────[/grey50]")
    
    console.print("")  # Empty line after logo

if __name__ == "__main__":
    # In Python, we check __name__ to see if the script is run directly
    animate()