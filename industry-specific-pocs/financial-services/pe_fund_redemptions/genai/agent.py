import logging
import os
import re
from bedrock_agentcore import BedrockAgentCoreApp
from agent_config import create_strands_agent

logger = logging.getLogger(__name__)

app = BedrockAgentCoreApp()

def abbreviate_model(model_id):
    """Convert full model ID to abbreviated form for S3 prefix"""
    model_abbreviations = {
        'us.amazon.nova-micro-v1:0': 'nova-micro',
        'us.amazon.nova-pro-v1:0': 'nova-pro', 
        'us.amazon.nova-premier-v1:0': 'nova-premier',
        'us.anthropic.claude-3-5-haiku-20241022-v1:0': 'haiku-3-5',
        'us.anthropic.claude-sonnet-4-20250514-v1:0': 'sonnet-4'
    }
    return model_abbreviations.get(model_id)

ALLOWED_PERSONALITIES = {'pe', 'mcp', 'analyst'}
OWNER_ID_PATTERN = re.compile(r'[0-9a-f]{32}')
SESSION_ID_PATTERN = re.compile(r'[A-Za-z0-9_-]{1,64}')

@app.entrypoint
async def agent_invocation(payload):
    user_message = payload.get("prompt", "No prompt found in input...")
    model_selected = payload.get("model", "us.amazon.nova-pro-v1:0")
    model_persona = payload.get("personality", "pe")
    session_id = payload.get("session_id", "default-session")
    s3_session_bucket = payload.get("s3sessionbucket", "")
    fund_documents_bucket = payload.get("fund_documents_bucket", "")
    knowledge_base_id = payload.get("knowledge_base_id", "")
    
    # Set environment variables if provided
    if fund_documents_bucket:
        os.environ['FUND_DOCUMENTS_BUCKET'] = fund_documents_bucket
        print(f'Set FUND_DOCUMENTS_BUCKET to: {fund_documents_bucket}')
    
    if knowledge_base_id:
        os.environ['KNOWLEDGE_BASE_ID'] = knowledge_base_id
        print(f'Set KNOWLEDGE_BASE_ID to: {knowledge_base_id}')
    
    print(f'Request - Model: {model_selected}, Personality: {model_persona}, Session: {session_id}, S3 Bucket: {s3_session_bucket}, Fund Bucket: {fund_documents_bucket}, KB ID: {knowledge_base_id}')
    
    # The owner id is set by the stream Lambda from the verified caller identity; the S3 prefix
    # is built from it, never from the client-chosen session id. Fail closed if it is absent
    # whenever sessions are stored in S3 (without a session bucket nothing is stored).
    # The runtime trusts this value, so only the stream Lambda should hold
    # bedrock-agentcore:InvokeAgentRuntime on this runtime; anyone else with that permission can set it.
    owner_id = payload.get("owner_id", "")
    model_abbrev = abbreviate_model(model_selected)
    if (not isinstance(session_id, str) or not SESSION_ID_PATTERN.fullmatch(session_id)
            or model_abbrev is None or model_persona not in ALLOWED_PERSONALITIES
            or (s3_session_bucket and (not isinstance(owner_id, str)
                                       or not OWNER_ID_PATTERN.fullmatch(owner_id)))):
        logger.warning("Rejected invocation: missing owner or invalid session, model or personality")
        yield {"type": "error", "message": "Invalid request."}
        yield {"type": "done"}
        return
    actual_session_id = session_id
    s3_prefix = f"{owner_id}/{model_abbrev}" if s3_session_bucket else None  # owner/model format

    # Handle MCP vs Local personality with completely different flows
    if model_persona == 'mcp':
        print("🔧 MCP personality selected - setting up MCP connection")
        try:
            import boto3
            import json
            import requests
            from strands.tools.mcp.mcp_client import MCPClient
            from mcp.client.streamable_http import streamablehttp_client
            
            # Get MCP credentials from Secrets Manager
            secrets_client = boto3.client('secretsmanager', region_name='us-east-1')
            sec_valu = secrets_client.get_secret_value(SecretId='pe_mcp_auth')
            secret_data = json.loads(sec_valu['SecretString'])
            
            client_info = secret_data['client_info']
            gateway_url = secret_data['gateway_url']
            
            # gateway_url comes from the same secret as the OAuth client secret,
            # so log only that it was found.
            print("🔧 Got MCP Gateway URL from Secrets Manager")
            
            # Get access token
            response = requests.post(
                client_info['token_endpoint'],
                data=f"grant_type=client_credentials&client_id={client_info['client_id']}&client_secret={client_info['client_secret']}",
                headers={'Content-Type': 'application/x-www-form-urlencoded'},
                timeout=30
            )
            access_token = response.json()['access_token']
            print("🔧 Got MCP access token")
            
            # Create MCP transport and client
            transport = streamablehttp_client(gateway_url, headers={"Authorization": f"Bearer {access_token}"})
            mcp_client = MCPClient(lambda: transport)
            print("🔧 Created MCP client")
            
            # tell UI to reset
            yield {"type": "start"}

            # MCP Agent Flow - entire lifecycle within MCP context (like CLI)
            with mcp_client:
                print("🔧 Inside MCP client context")
                
                # Get tools (same as CLI)
                tools = []
                more_tools = True
                pagination_token = None
                while more_tools:
                    tmp_tools = mcp_client.list_tools_sync(pagination_token=pagination_token)
                    tools.extend(tmp_tools)
                    if tmp_tools.pagination_token is None:
                        more_tools = False
                    else:
                        pagination_token = tmp_tools.pagination_token
                
                print(f"🔧 Found {len(tools)} MCP tools: {[tool.tool_name for tool in tools]}")
                
                # Create agent with MCP tools (same as CLI)
                agent = create_strands_agent(
                    model=model_selected, 
                    personality=model_persona,
                    session_id=actual_session_id,
                    s3_bucket=s3_session_bucket,
                    s3_prefix=s3_prefix,
                    tools=tools
                )
                
                print("🔧 Created MCP agent, starting streaming")
                
                # Stream response within MCP context
                try:
                    async for event in agent.stream_async(user_message):
                        # Yield text data events
                        txt = event.get("data")
                        if isinstance(txt, str) and txt:
                            yield {"type": "token", "text": txt}
                            
                except Exception:
                    # Surface a generic error to the UI; details stay in the logs.
                    logger.exception("Agent streaming failed")
                    yield {"type": "error", "message": "The agent could not complete the request."}

                # done marker for UI to stop spinners, etc.
                yield {"type": "done"}
                
        except Exception:
            logger.exception("Failed to set up MCP")
            yield {"type": "error", "message": "MCP setup failed. Check server logs for details."}
            yield {"type": "done"}
            
    else:
        # Local Agent Flow - original logic
        print("🔧 Creating agent with local tools")
        agent = create_strands_agent(
            model=model_selected, 
            personality=model_persona,
            session_id=actual_session_id,
            s3_bucket=s3_session_bucket,
            s3_prefix=s3_prefix
        )
        
        # tell UI to reset
        yield {"type": "start"}

        try:
            async for event in agent.stream_async(user_message):
                # Yield text data events
                txt = event.get("data")
                if isinstance(txt, str) and txt:
                    yield {"type": "token", "text": txt}
                    
        except Exception:
            # Surface a generic error to the UI; details stay in the logs.
            logger.exception("Agent streaming failed")
            yield {"type": "error", "message": "The agent could not complete the request."}

        # done marker for UI to stop spinners, etc.
        yield {"type": "done"}

if __name__ == "__main__":
    app.run()
