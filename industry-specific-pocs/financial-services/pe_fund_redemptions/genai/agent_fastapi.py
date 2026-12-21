import logging

from fastapi import FastAPI, HTTPException
from pydantic import BaseModel
from typing import Dict, Any
from datetime import datetime,timezone
from fastapi.responses import StreamingResponse
from agent_config import create_strands_agent


logger = logging.getLogger(__name__)

app = FastAPI(title="Strands Agent Server", version="1.0.0")

# Create agent using shared configuration
strands_agent = create_strands_agent()

class InvocationRequest(BaseModel):
    input: Dict[str, Any]

class InvocationResponse(BaseModel):
    output: Dict[str, Any]

@app.post("/invocations", response_model=InvocationResponse)
async def invoke_agent_stream(request: InvocationRequest):
    try:
        user_message = request.input.get("prompt", "")
        if not user_message:
            raise HTTPException(
                status_code=400,
                detail="No prompt found in input. Please provide a 'prompt' key in the input."
            )

        async def generate_stream():
            try:
                async for event in strands_agent.stream_async(user_message):
                    if "data" in event:
                        # Stream the actual agent reasoning and responses
                        yield event["data"]
            except Exception:
                # Log details server-side only; never stream exception text to the client.
                logger.exception("Agent stream failed")
                yield "Error: the agent could not complete the request."

        return StreamingResponse(
            generate_stream(),
            media_type="text/plain",
            headers={"Cache-Control": "no-cache", "Connection": "keep-alive"}
        )

    except HTTPException:
        raise
    except Exception:
        logger.exception("Agent processing failed")
        raise HTTPException(status_code=500, detail="Agent processing failed")

@app.get("/ping")
async def ping():
    return {"status": "healthy"}

if __name__ == "__main__":
    import uvicorn
    import os
    # Use environment variable for host binding, default to localhost for security
    host = os.getenv("FASTAPI_HOST", "127.0.0.1")  # nosec B104 - host is configurable via environment
    uvicorn.run(app, host=host, port=8080)