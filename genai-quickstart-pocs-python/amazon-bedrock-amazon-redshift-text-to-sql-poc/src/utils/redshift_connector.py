"""
Redshift connector for the GenAI Sales Analyst application.
"""
import json
import os
import time
import psycopg2
from botocore.exceptions import ClientError
from dotenv import load_dotenv

from src.utils.sql_validation import validate_readonly_sql

# Load environment variables
load_dotenv()

_CACHE_SECONDS = 300  # the managed secret rotates about weekly
_cache = {'password': None, 'expires': 0.0}


def _get_password():
    """Return the Redshift password without any built-in default.

    Order: REDSHIFT_PASSWORD, then the Secrets Manager secret in
    REDSHIFT_SECRET_ARN, then the secret Redshift manages for the cluster
    (REDSHIFT_CLUSTER_ID, default sales-analyst-cluster).
    """
    password = os.getenv('REDSHIFT_PASSWORD')
    if password:
        return password
    if _cache['password'] and time.monotonic() < _cache['expires']:
        return _cache['password']
    import boto3
    region = os.getenv('AWS_REGION', 'us-east-1')
    secret_arn = os.getenv('REDSHIFT_SECRET_ARN')
    if not secret_arn:
        try:
            cluster = boto3.client('redshift', region_name=region).describe_clusters(
                ClusterIdentifier=os.getenv('REDSHIFT_CLUSTER_ID', 'sales-analyst-cluster'))['Clusters'][0]
            secret_arn = cluster.get('MasterPasswordSecretArn')
        except ClientError as e:
            # Only a missing cluster means "not configured"; AccessDenied,
            # throttling or a wrong Region must surface with their real cause.
            if e.response.get('Error', {}).get('Code') != 'ClusterNotFound':
                raise
            secret_arn = None
    if not secret_arn:
        raise RuntimeError(
            "Redshift password not configured. Set REDSHIFT_SECRET_ARN to the "
            "Secrets Manager secret of the cluster master user, or set "
            "REDSHIFT_PASSWORD for a cluster you manage yourself.")
    secret = boto3.client('secretsmanager', region_name=region).get_secret_value(SecretId=secret_arn)
    password = json.loads(secret['SecretString'])['password']
    _cache.update(password=password, expires=time.monotonic() + _CACHE_SECONDS)
    return password


def get_redshift_connection():
    """
    Get a connection to Redshift.
    
    Returns:
        Redshift connection object
    """
    # Get credentials from environment variables
    host = os.getenv('REDSHIFT_HOST')
    if not host or host == 'NOT_SET':
        raise Exception("Redshift host not configured yet. Please wait for setup to complete.")
        
    port = os.getenv('REDSHIFT_PORT', '5439')
    database = os.getenv('REDSHIFT_DATABASE', 'sales_analyst')
    # No default user: the application must be told which database user to use
    # (the read-only user described in the README), never an implied administrator.
    user = os.getenv('REDSHIFT_USER')
    if not user:
        raise RuntimeError(
            "REDSHIFT_USER must be set. Use the read-only database user "
            "described in the README."
        )
    password = _get_password()
    
    # For localhost connections (SSM tunnel), force IPv4
    if host == 'localhost':
        host = '127.0.0.1'
    
    # Connect to Redshift with timeout
    conn = psycopg2.connect(
        host=host,
        port=port,
        database=database,
        user=user,
        password=password,
        sslmode='require',
        connect_timeout=30  # Increased timeout for tunnel connections
    )
    
    return conn

def execute_query(query):
    """
    Execute a SQL query on Redshift.
    
    Args:
        query: SQL query to execute
        
    Returns:
        List of dictionaries with query results
    """
    # Only a single read-only query is run; anything else raises UnsafeSQLError.
    safe_query = validate_readonly_sql(query)

    conn = get_redshift_connection()
    try:
        cursor = conn.cursor()
        cursor.execute(safe_query)
        results = cursor.fetchall()

        # Convert to list of dictionaries
        columns = [desc[0] for desc in cursor.description] if cursor.description else []
        return [dict(zip(columns, row)) for row in results]
    finally:
        conn.close()

def get_available_databases():
    """
    Get a list of available databases.
    
    Returns:
        List of database names
    """
    conn = get_redshift_connection()
    try:
        cursor = conn.cursor()
        cursor.execute("SELECT datname FROM pg_database WHERE datistemplate = false")
        results = cursor.fetchall()
        return [row[0] for row in results]
    finally:
        conn.close()

def get_available_schemas(database):
    """
    Get a list of available schemas in a database.
    
    Args:
        database: Database name
        
    Returns:
        List of schema names
    """
    conn = get_redshift_connection()
    try:
        cursor = conn.cursor()
        cursor.execute("SELECT schema_name FROM information_schema.schemata")
        results = cursor.fetchall()
        return [row[0] for row in results]
    finally:
        conn.close()

def get_available_tables(database, schema):
    """
    Get a list of available tables in a schema.
    
    Args:
        database: Database name
        schema: Schema name
        
    Returns:
        List of table names
    """
    conn = get_redshift_connection()
    try:
        cursor = conn.cursor()
        # Use parameterized query to prevent SQL injection
        cursor.execute("SELECT table_name FROM information_schema.tables WHERE table_schema = %s", (schema,))
        results = cursor.fetchall()
        return [row[0] for row in results]
    finally:
        conn.close()

def get_table_columns(database, schema, table):
    """
    Get a list of columns in a table.
    
    Args:
        database: Database name
        schema: Schema name
        table: Table name
        
    Returns:
        DataFrame with column information
    """
    import pandas as pd
    
    conn = get_redshift_connection()
    try:
        cursor = conn.cursor()
        
        # Get column information using information_schema
        cursor.execute("""
            SELECT column_name, data_type, is_nullable, column_default
            FROM information_schema.columns 
            WHERE table_schema = %s AND table_name = %s
            ORDER BY ordinal_position
        """, (schema, table))
        results = cursor.fetchall()
        
        # Create DataFrame
        if results:
            df = pd.DataFrame(results, columns=['column_name', 'data_type', 'is_nullable', 'column_default'])
            df['description'] = ''
            df['table_name'] = table
        else:
            df = pd.DataFrame()
        
        return df
    finally:
        conn.close()